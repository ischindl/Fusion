// @vitest-environment jsdom
/*
FNXC:StashScopeDiscoverUI 2026-12-04-21:05 (operator decision, same day):
Behavior of the Settings > Memory scope button. What matters here is not that a button exists but which
outcomes are ALLOWED to touch the form:

- only a single unambiguous answer fills the field, and it fills without persisting (the copy has to say Save);
- an answer equal to what is already configured must not rewrite the field (a no-op write would mark the
  whole settings form dirty and advertise a change that did not happen);
- `ambiguous`, `not-provisioned`, and every transport refusal must adopt nothing at all — a guessed scope is
  a hard 403 on every later memory read (scope-contract-for-integrators.md §3, no fallback), so the button
  may only ever be the operator's instrument, never a decider.

The refusal loop covers the whole closed vocabulary on purpose: a code that falls through to a generic
"nothing found" sentence is the misreport this family of components exists to prevent.
*/
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import * as jestDomMatchers from "@testing-library/jest-dom/matchers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, def?: unknown, opts?: Record<string, unknown>) => {
      if (typeof def !== "string") return key;
      return def.replace(/\{\{(\w+)\}\}/g, (_m: string, k: string) => String(opts?.[k] ?? ""));
    },
  }),
}));

const discoverMock = vi.hoisted(() => vi.fn());

vi.mock("../../../api/system/memory.js", () => ({
  discoverStashScope: discoverMock,
}));

expect.extend(jestDomMatchers);

import { StashScopeDiscover } from "../StashScopeDiscover";

afterEach(() => cleanup());

const SCOPE_A = "11111111-1111-4111-8111-111111111111";
const SCOPE_B = "22222222-2222-4222-8222-222222222222";

function respond(over: Record<string, unknown>) {
  discoverMock.mockResolvedValue({ appliedToSettings: false, currentConfigured: null, ...over });
}

function renderOne(onAdopt = vi.fn(), currentScope: string | null = null) {
  render(
    <StashScopeDiscover
      projectId="p-1"
      currentScope={currentScope}
      label="Fusion"
      onAdopt={onAdopt}
    />,
  );
  return onAdopt;
}

function button(): HTMLButtonElement {
  return screen.getByRole("button", { name: /Find scope in Stash/i }) as HTMLButtonElement;
}

beforeEach(() => {
  discoverMock.mockReset();
});

describe("StashScopeDiscover", () => {
  it("offers exactly one action before anything is asked", () => {
    respond({ outcome: "not-provisioned", candidates: [] });
    renderOne();

    expect(screen.getByRole("button", { name: /Find scope in Stash/i })).toBeVisible();
    expect(discoverMock).not.toHaveBeenCalled();
  });

  it("fills the field on a single unambiguous answer and says Save is what stores it", async () => {
    respond({ outcome: "adopted", scopeUserId: SCOPE_A });
    const onAdopt = renderOne();

    fireEvent.click(button());

    await waitFor(() => expect(onAdopt).toHaveBeenCalledWith(SCOPE_A));
    expect(await screen.findByText(/Nothing is stored until you press Save/i)).toBeInTheDocument();
  });

  it("asks for the project it was given, with the label that resolves ambiguity", async () => {
    respond({ outcome: "adopted", scopeUserId: SCOPE_A });
    renderOne(vi.fn(), null);

    fireEvent.click(button());

    await waitFor(() => expect(discoverMock).toHaveBeenCalledTimes(1));
    expect(discoverMock.mock.calls[0]?.[0]).toMatchObject({ projectId: "p-1", label: "Fusion" });
  });

  it("does not rewrite the field when Stash names the scope already configured", async () => {
    respond({ outcome: "adopted", scopeUserId: SCOPE_A, currentConfigured: SCOPE_A, matchesCurrent: true });
    const onAdopt = renderOne(vi.fn(), SCOPE_A);

    fireEvent.click(button());

    await waitFor(() => expect(discoverMock).toHaveBeenCalledTimes(1));
    expect(onAdopt).not.toHaveBeenCalled();
    expect(await screen.findByText(/is the scope already configured here/i)).toBeInTheDocument();
  });

  it("lists several workspaces and adopts nothing until the operator clicks one", async () => {
    respond({
      outcome: "ambiguous",
      candidates: [
        { workspaceId: "w-a", name: "Fusion", scopeUserId: SCOPE_A },
        { workspaceId: "w-b", name: "rozvrh", scopeUserId: SCOPE_B },
      ],
    });
    const onAdopt = renderOne();

    fireEvent.click(button());

    await waitFor(() => expect(screen.getByText(/did not pick one/i)).toBeInTheDocument());
    expect(onAdopt).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /Use rozvrh/i }));

    await waitFor(() => expect(onAdopt).toHaveBeenCalledWith(SCOPE_B));
    expect(screen.getByText(/Nothing is stored until you press Save/i)).toBeInTheDocument();
  });

  it("says there is nothing to adopt when the key has no workspace, and writes nothing", async () => {
    respond({ outcome: "not-provisioned", candidates: [] });
    const onAdopt = renderOne();

    fireEvent.click(button());

    expect(await screen.findByText(/lists no workspace for this key/i)).toBeInTheDocument();
    expect(onAdopt).not.toHaveBeenCalled();
  });

  it.each([
    "key-unresolved",
    "refused-auth",
    "refused-scope",
    "rejected-request",
    "timeout",
    "no-connection",
    "unreachable",
    "malformed",
  ])("reports the refusal %s as itself and adopts nothing", async (code) => {
    respond({ outcome: code });
    const onAdopt = renderOne();

    fireEvent.click(button());

    // The status line must name the code it measured, and must never collapse into "nothing exists" —
    // that misreport is what would send an operator off to provision a second, unrecoverable workspace.
    await waitFor(() => expect(document.querySelector(`[data-outcome="${code}"]`)).toBeTruthy());
    expect(document.querySelector(`[data-outcome="${code}"]`)?.textContent).toBeTruthy();
    expect(screen.queryByText(/lists no workspace for this key/i)).not.toBeInTheDocument();
    expect(onAdopt).not.toHaveBeenCalled();
  });

  it("carries the count of rows whose scope id the server would reject", async () => {
    respond({ outcome: "adopted", scopeUserId: SCOPE_A, skippedNonUuidCount: 2 });
    renderOne();

    fireEvent.click(button());

    expect(await screen.findByText(/2 listed row\(s\) carry a scope id that is not a UUID/i)).toBeInTheDocument();
  });

  it("reports a thrown lookup as a failed lookup, not as an empty scope", async () => {
    discoverMock.mockRejectedValue(new Error("503 isolation_mode_unsupported_on_host"));
    const onAdopt = renderOne();

    fireEvent.click(button());

    expect(await screen.findByText(/Scope lookup failed/i)).toBeInTheDocument();
    expect(screen.queryByText(/lists no workspace/i)).not.toBeInTheDocument();
    expect(onAdopt).not.toHaveBeenCalled();
  });

  it("does not stack duplicate lookups while one is in flight", async () => {
    let release: (value: unknown) => void = () => {};
    discoverMock.mockReturnValue(new Promise((resolve) => { release = resolve; }));
    renderOne();

    fireEvent.click(button());
    const busy = button();
    expect(busy).toBeDisabled();
    fireEvent.click(busy);

    expect(discoverMock).toHaveBeenCalledTimes(1);
    release({ outcome: "not-provisioned", candidates: [], appliedToSettings: false, currentConfigured: null });
    await waitFor(() => expect(button()).toBeEnabled());
  });
});
