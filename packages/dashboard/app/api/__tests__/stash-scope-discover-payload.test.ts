import { beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:StashScopeDiscoverUI 2026-12-04-21:05 (operator decision, same day):
The Settings button was specified as "discover, only fills the field", and the ONLY thing that keeps the
route's write arm shut from the UI is this request body: `apply: true` is what makes
`POST /api/memory/stash/scope` write `stashScopeUserId`, and `op: "provision"` is the verb that can create a
Stash workspace — a create the contract says is not idempotent and has no delete. A component test cannot see
either key, because it mocks this function; so the payload is pinned at the client, where the body is built.
Same request-level reasoning as `archive-task-payload.test.ts`.
*/

const apiMock = vi.hoisted(() => vi.fn());

vi.mock("../client/client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../client/client.js")>();
  return { ...actual, api: apiMock };
});

import { discoverStashScope } from "../system/memory.js";

function lastUrl(): string {
  return String(apiMock.mock.calls.at(-1)?.[0]);
}

function lastBody(): string {
  return String((apiMock.mock.calls.at(-1)?.[1] as RequestInit | undefined)?.body ?? "");
}

describe("discoverStashScope request payload", () => {
  beforeEach(() => {
    apiMock.mockReset().mockResolvedValue({ outcome: "not-provisioned", candidates: [], appliedToSettings: false, currentConfigured: null });
  });

  it("posts a bare discover with no body keys at all", async () => {
    await discoverStashScope();

    expect(lastUrl()).toBe("/memory/stash/scope");
    expect((apiMock.mock.calls.at(-1)?.[1] as RequestInit).method).toBe("POST");
    expect(JSON.parse(lastBody())).toEqual({});
  });

  it("never carries the settings-write flag or the provisioning verb", async () => {
    await discoverStashScope({ label: "Fusion", projectId: "p-1" });

    const body = JSON.parse(lastBody()) as Record<string, unknown>;
    expect(body).toEqual({ label: "Fusion" });
    expect(body).not.toHaveProperty("apply");
    expect(body).not.toHaveProperty("op");
    expect(lastBody()).not.toContain("apply");
  });

  it("scopes the lookup to the project the settings screen is showing", async () => {
    await discoverStashScope({ projectId: "p-1" });

    expect(lastUrl()).toBe("/memory/stash/scope?projectId=p-1");
  });

  it("omits an empty label instead of sending a blank one", async () => {
    await discoverStashScope({ label: "   ", projectId: "p-1" });

    expect(JSON.parse(lastBody())).toEqual({});
  });
});
