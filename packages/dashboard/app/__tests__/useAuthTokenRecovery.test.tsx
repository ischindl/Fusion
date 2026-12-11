import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
FNXC:AuthTokenRecovery 2026-12-11-23:24:
The recovery wall has two doors now: it opens on the daemon-auth 401 latch and it closes on the
resolution seam auth.ts added for the measured cold-start race (a token-bearing authenticated
/api/* success retires a stale latch). These tests pin both directions plus the mount-time latch
read that covers the one-shot event firing before React mounts its listener.

Note: the patched fetch captures the underlying transport at install time, so every test drives
response changes through ONE call-count/URL-shaped spy installed BEFORE installAuthFetch() —
reassigning window.fetch after install would not reach the wrapper's captured original.
*/
import {
  AUTH_TOKEN_RECOVERY_REQUIRED_EVENT,
  AUTH_TOKEN_RECOVERY_RESOLVED_EVENT,
  clearAuthToken,
  hasDaemonAuthFailure,
  installAuthFetch,
} from "../auth";
import { useAuthTokenRecovery } from "../hooks/useAuthTokenRecovery";

const originalFetch = window.fetch;

function daemonAuth401(): Response {
  return new Response(
    JSON.stringify({ error: "Unauthorized", message: "Valid bearer token required" }),
    { status: 401, headers: { "content-type": "application/json" } },
  );
}

function ok200(): Response {
  return new Response(JSON.stringify({ ok: true }), { status: 200 });
}

function installWithSpy(spy: ReturnType<typeof vi.fn>): void {
  window.fetch = spy as unknown as typeof window.fetch;
  delete (window as Window & { __fnAuthFetchInstalled?: boolean }).__fnAuthFetchInstalled;
  installAuthFetch();
}

describe("useAuthTokenRecovery", () => {
  beforeEach(() => {
    /*
    FNXC:AuthTokenRecovery 2026-12-11-23:24:
    The auth module's latch and cached token persist across tests in one file. Without this
    reset a previous test's latch makes `vi.waitFor(hasDaemonAuthFailure)` pass instantly,
    so the test advances while its own first 401's async body detection is still pending —
    and that late detection re-latches AFTER the success under test cleared it (measured
    2026-12-11: "closes a mount-opened wall" failed only in file order, passed isolated).
    clearAuthToken() restores the honest cold latch state every test starts from.
    */
    clearAuthToken();
    window.fetch = originalFetch;
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    delete (window as Window & { __fnAuthFetchInstalled?: boolean }).__fnAuthFetchInstalled;
  });

  afterEach(() => {
    window.fetch = originalFetch;
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    delete (window as Window & { __fnAuthFetchInstalled?: boolean }).__fnAuthFetchInstalled;
  });

  it("opens on the recovery event and closes on the resolution event", () => {
    const { result } = renderHook(() => useAuthTokenRecovery());
    expect(result.current.open).toBe(false);

    act(() => {
      window.dispatchEvent(new CustomEvent(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT));
    });
    expect(result.current.open).toBe(true);

    act(() => {
      window.dispatchEvent(new CustomEvent(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT));
    });
    expect(result.current.open).toBe(false);
  });

  it("opens at mount when a daemon-auth failure is already latched (missed one-shot event)", async () => {
    window.localStorage.setItem("fn.authToken", "stale-token");
    installWithSpy(vi.fn(async () => daemonAuth401()));

    await fetch("/api/tasks");
    await vi.waitFor(() => {
      expect(hasDaemonAuthFailure()).toBe(true);
    });

    const { result } = renderHook(() => useAuthTokenRecovery());
    expect(result.current.open).toBe(true);
  });

  it("closes a mount-opened wall when an authenticated success retires the latch", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-token");
    let calls = 0;
    installWithSpy(
      vi.fn(async () => {
        calls += 1;
        return calls === 1 ? daemonAuth401() : ok200();
      }),
    );

    await fetch("/api/tasks"); // 401 → latch
    await vi.waitFor(() => {
      expect(hasDaemonAuthFailure()).toBe(true);
    });

    const { result } = renderHook(() => useAuthTokenRecovery());
    expect(result.current.open).toBe(true);

    // The patched fetch dispatches the resolved event synchronously inside its
    // then-chain; act() flushes the hook's resulting state update.
    await act(async () => {
      await fetch("/api/tasks?retry=1"); // 200 with bearer → resolve
    });
    expect(hasDaemonAuthFailure()).toBe(false);
    expect(result.current.open).toBe(false);
  });

  it("keeps the wall open across a token-less public success (bare start)", async () => {
    installWithSpy(
      vi.fn(async (input: RequestInfo | URL) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        return url.includes("/api/health") ? ok200() : daemonAuth401();
      }),
    );

    await fetch("/api/tasks"); // no token stored → 401 → latch
    await vi.waitFor(() => {
      expect(hasDaemonAuthFailure()).toBe(true);
    });

    const { result } = renderHook(() => useAuthTokenRecovery());
    expect(result.current.open).toBe(true);

    await fetch("/api/health"); // public 200, no bearer → wall stays
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasDaemonAuthFailure()).toBe(true);
    expect(result.current.open).toBe(true);
  });
});
