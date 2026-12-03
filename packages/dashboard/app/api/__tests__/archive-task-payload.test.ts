import { beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:ForkedProductLine 2026-12-02-07:19 (RUFU-564):
The archived lane's client surface, tested at the request level rather than the component level,
because every one of these three requests has a server-side contract the caller cannot approximate:
`archive` takes its lineage-recovery flag as a QUERY parameter, `unarchive` has no body at all (the
server resolves the destination lane from the card's own history), and `archive-all-done` is refused
400 without an explicit `{ confirm: true }`. A client that drifts on any of the three fails at the
route, which is exactly the class of bug a component test cannot see.
*/

const proxyApiMock = vi.hoisted(() => vi.fn());

vi.mock("../client/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client/client.js")>();
  return {
    ...actual,
    api: proxyApiMock,
    proxyApi: proxyApiMock,
  };
});

import { archiveAllDone, archiveTask, unarchiveTask } from "../tasks/tasks-lifecycle.js";
import { fetchArchivedTasks } from "../tasks/tasks.js";

function lastUrl(): string {
  return String(proxyApiMock.mock.calls.at(-1)?.[0]);
}

function lastOptions(): RequestInit | undefined {
  return proxyApiMock.mock.calls.at(-1)?.[1] as RequestInit | undefined;
}

describe("archive client payloads", () => {
  beforeEach(() => {
    proxyApiMock.mockReset().mockResolvedValue({ archived: [], tasks: [], total: 0, hasMore: false });
  });

  it("posts archive as a lane-less transition with no body", async () => {
    await archiveTask("FN-1");

    expect(lastUrl()).toBe("/tasks/FN-1/archive");
    expect(lastOptions()?.method).toBe("POST");
    expect(lastOptions()?.body).toBeUndefined();
  });

  it("sends the lineage-unlink recovery as a query parameter, not a body", async () => {
    await archiveTask("FN-1", undefined, { removeLineageReferences: true });

    expect(lastUrl()).toContain("/tasks/FN-1/archive?removeLineageReferences=true");
    expect(lastOptions()?.body).toBeUndefined();
  });

  it("keeps project scope on the archive URL", async () => {
    await archiveTask("FN-1", "proj-9");

    expect(lastUrl()).toContain("/tasks/FN-1/archive");
    expect(lastUrl()).toContain("projectId=proj-9");
  });

  it("posts unarchive with no body so the server owns the destination lane", async () => {
    await unarchiveTask("FN-1", "proj-9");

    expect(lastUrl()).toContain("/tasks/FN-1/unarchive");
    expect(lastOptions()?.method).toBe("POST");
    expect(lastOptions()?.body).toBeUndefined();
  });

  it("sends the machine-level confirm ack for the bulk sweep", async () => {
    await archiveAllDone();

    expect(lastUrl()).toBe("/tasks/archive-all-done");
    expect(JSON.parse(String(lastOptions()?.body))).toEqual({ confirm: true });
  });

  it("answers a skipped-less result with an empty skip list, never undefined", async () => {
    // The caller has to report WHY a Done card stayed unarchived; an absent key would read as
    // "nothing to report" only because the type let it be undefined.
    proxyApiMock.mockResolvedValue({ archived: [{ id: "FN-2" }] });

    await expect(archiveAllDone()).resolves.toEqual({ archived: [{ id: "FN-2" }], skipped: [] });
  });

  it("pages the archived lane with its own sort order", async () => {
    await fetchArchivedTasks("proj-9", 25, 50, "task-id-desc");

    expect(lastUrl()).toContain("/tasks/archived?");
    expect(lastUrl()).toContain("limit=25");
    expect(lastUrl()).toContain("offset=50");
    expect(lastUrl()).toContain("sort=task-id-desc");
    expect(lastUrl()).toContain("projectId=proj-9");
  });
});
