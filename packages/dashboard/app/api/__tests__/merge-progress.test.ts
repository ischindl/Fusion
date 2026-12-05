/*
FNXC:MergeProgressRead 2026-12-05-12:07 (RUFU-1341):
The merge-progress read at the request level. The endpoint's path is two segments under the card id
(`/tasks/:id/merge-progress`) while the project banner is a one-segment literal
(`/api/tasks/merge-advance-events`); only the client pins which one a caller actually reaches, and a
component test cannot see a wrong path. The task id is interpolated into the path, so encoding is a
real assertion, not decoration.
*/
import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMock = vi.hoisted(() => vi.fn());

vi.mock("../client/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client/client.js")>();
  return { ...actual, api: apiMock };
});

import { fetchTaskMergeProgress } from "../tasks/merge-progress.js";

function lastUrl(): string {
  return String(apiMock.mock.calls.at(-1)?.[0]);
}

describe("fetchTaskMergeProgress", () => {
  beforeEach(() => {
    apiMock.mockReset();
  });

  it("reads the per-card two-segment path through the shared client", async () => {
    apiMock.mockResolvedValue({ taskId: "RUFU-1104", availability: "available", phases: [] });

    await fetchTaskMergeProgress("RUFU-1104");

    expect(lastUrl()).toBe("/tasks/RUFU-1104/merge-progress");
    // A GET: the shared client is what queues it behind the board's other reads.
    expect(apiMock.mock.calls.at(-1)?.[1]).toBeUndefined();
  });

  it("scopes the read to a project and percent-encodes the card id", async () => {
    apiMock.mockResolvedValue({ taskId: "RUFU/1104", availability: "available", phases: [] });

    await fetchTaskMergeProgress("RUFU/1104", "project A");

    expect(lastUrl()).toBe("/tasks/RUFU%2F1104/merge-progress?projectId=project%20A");
  });

  it("does not swallow a failed read into an empty projection", async () => {
    apiMock.mockRejectedValue(new Error("gateway unavailable"));

    await expect(fetchTaskMergeProgress("RUFU-1104")).rejects.toThrow("gateway unavailable");
  });
});
