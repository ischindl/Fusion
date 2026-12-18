/*
FNXC:EngineStatusFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
The rendered-surface half of the durable engine-start failure carrier. The motivating symptom: the
board presented a project whose engine failed to start as idle guidance ("Start it now to
reconnect"), identical to a never-started project, so an operator could not tell an outage from an
absence. These cases mount the banner against the exact payloads Step 3's `/api/engine/status`
handler produces for both shapes and assert the failure line (engineBanner.stalled) renders with
the recorded message, the remediation copy stays reachable in the manager-free shape, and the
Start action appears exactly when the server says it can start.

The i18n mock resolves against the REAL English catalog (same pattern as the sibling
components/__tests__/EngineStatusBanner.test.tsx): a fallback-only mock cannot tell a wired key
from a missing one, and every assertion below depends on catalog copy, not the call-site default.
*/
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineStatusBanner } from "../components/EngineStatusBanner";
import * as api from "../api";

vi.mock("react-i18next", async () => {
  const { readAppFile } = await import("../test/cssFixture");
  const catalog = JSON.parse(readAppFile("../../i18n/locales/en/app.json")) as Record<string, unknown>;

  const lookup = (key: string): string | undefined => {
    const path = key.split(".");
    let node: unknown = catalog;
    for (const segment of path) {
      if (typeof node !== "object" || node === null) return undefined;
      node = (node as Record<string, unknown>)[segment];
    }
    return typeof node === "string" ? node : undefined;
  };

  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string, values?: Record<string, string>) => {
        let text = lookup(key) ?? fallback ?? key;
        if (values) {
          for (const [name, value] of Object.entries(values)) {
            text = text.replace(`{{${name}}}`, value);
          }
        }
        return text;
      },
    }),
  };
});

vi.mock("../api", () => ({
  fetchEngineStatus: vi.fn(),
  startEngine: vi.fn(),
}));

const mockFetchEngineStatus = vi.mocked(api.fetchEngineStatus);

const FAILURE_AT = new Date(Date.now() - 45_000).toISOString();

/** The exact manager-backed outage payload Step 3's handler produces (canStart: true, honest lanes). */
function managerBackedFailurePayload() {
  return {
    connected: false,
    starting: false,
    canStart: true,
    reason: "start-failed",
    failureCount: 3,
    runningAgentCount: 0,
    lastStartFailure: {
      at: FAILURE_AT,
      stage: "runtime-start",
      message: "Engine start did not settle within its deadline",
      timedOut: true,
    },
    projectId: "project-a",
  };
}

/** The manager-free shape: the record exists, the payload cannot start anything (RUFU-938). */
function managerFreeFailurePayload() {
  return {
    connected: false,
    starting: false,
    canStart: false,
    reason: "start-failed",
    failureCount: 3,
    lastStartFailure: {
      at: FAILURE_AT,
      stage: "runtime-start",
      message: "Engine start did not settle within its deadline",
      timedOut: true,
    },
    projectId: "project-a",
  };
}

async function flushPromises(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

describe("EngineStatusBanner - recorded start failure", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    mockFetchEngineStatus.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("renders the recorded failure line, not idle guidance, for the manager-backed outage", async () => {
    mockFetchEngineStatus.mockResolvedValueOnce(managerBackedFailurePayload());

    render(<EngineStatusBanner projectId="project-a" />);

    const banner = await screen.findByTestId("engine-status-banner");
    // The failure line: engineBanner.stalled interpolated with the elapsed age and the recorded message.
    expect(banner).toHaveTextContent("Last start failed");
    expect(banner).toHaveTextContent("did not settle within its deadline");
    // The symptom guard: the banner must not read as the never-started idle shape.
    expect(banner).not.toHaveTextContent("no reason was recorded");
  });

  it("offers an enabled Start engine action because the server says canStart is true", async () => {
    mockFetchEngineStatus.mockResolvedValueOnce(managerBackedFailurePayload());

    render(<EngineStatusBanner projectId="project-a" />);

    await screen.findByTestId("engine-status-banner");
    const button = screen.getByTestId("engine-status-start-button");
    expect(button).toBeEnabled();
    expect(button).toHaveTextContent("Start engine");
    // The remediation body stays reachable alongside the failure line.
    expect(screen.getByTestId("engine-status-banner")).toHaveTextContent(
      "The engine for this project is not running",
    );
  });

  it("renders the fn serve remediation copy and NO start action in the manager-free shape", async () => {
    mockFetchEngineStatus.mockResolvedValueOnce(managerFreeFailurePayload());

    render(<EngineStatusBanner projectId="project-a" />);

    const banner = await screen.findByTestId("engine-status-banner");
    expect(banner).toHaveTextContent("Last start failed");
    expect(banner).toHaveTextContent("did not settle within its deadline");
    // The manager-free remediation: the dashboard cannot start engines from this process.
    expect(banner).toHaveTextContent("This dashboard cannot start engines from the current process");
    expect(banner).toHaveTextContent("fn serve");
    expect(screen.queryByTestId("engine-status-start-button")).toBeNull();
  });

  it("shows the error dot for a recorded outage, not the connecting dot", async () => {
    mockFetchEngineStatus.mockResolvedValueOnce(managerBackedFailurePayload());

    const { container } = render(<EngineStatusBanner projectId="project-a" />);
    await screen.findByTestId("engine-status-banner");

    // A recorded failure is not a live attempt and not another process's engine: the dot must read error.
    expect(container.querySelector(".status-dot--error")).not.toBeNull();
    expect(container.querySelector(".status-dot--connecting")).toBeNull();
  });

  it("keeps the failure line honest when a second render sees a cleared record", async () => {
    // First poll: outage. Second poll (after a successful start cleared the carrier): connected.
    mockFetchEngineStatus
      .mockResolvedValueOnce(managerBackedFailurePayload())
      .mockResolvedValueOnce({ connected: true, starting: false, canStart: false, projectId: "project-a" });

    const { queryByTestId } = render(<EngineStatusBanner projectId="project-a" />);
    const banner = await screen.findByTestId("engine-status-banner");
    expect(banner).toHaveTextContent("Last start failed");

    // Trigger the visibility-aware refetch path by polling again through the hook's interval.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      await flushPromises();
    });

    await vi.waitFor(() => expect(queryByTestId("engine-status-banner")).toBeNull());
  });
});