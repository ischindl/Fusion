import { beforeEach, describe, expect, it, vi } from "vitest";

async function loadAuthModule() {
  vi.resetModules();
  return import("../auth");
}

async function loadShellContextModule() {
  return import("../shell-context");
}

describe("shell handoff contract", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  it("builds and parses a valid remote launch", async () => {
    const {
      buildRemoteShellLaunchUrl,
      parseRemoteShellLaunchFromUrl,
      SHELL_TOKEN_PARAM,
      SHELL_KIND_PARAM,
      SHELL_MODE_PARAM,
      SHELL_PROFILE_ID_PARAM,
      SHELL_SERVER_BASE_URL_PARAM,
    } = await loadShellContextModule();

    const launchUrl = buildRemoteShellLaunchUrl({
      shellKind: "desktop",
      shellMode: "remote",
      profileId: "profile_1",
      serverBaseUrl: "https://remote.example.com/",
      serverLabel: "Remote A",
      token: "daemon-token",
      capabilities: { canOpenConnectionManager: true },
    });

    const parsedUrl = new URL(launchUrl);
    expect(parsedUrl.searchParams.get(SHELL_KIND_PARAM)).toBe("desktop");
    expect(parsedUrl.searchParams.get(SHELL_MODE_PARAM)).toBe("remote");
    expect(parsedUrl.searchParams.get(SHELL_PROFILE_ID_PARAM)).toBe("profile_1");
    expect(parsedUrl.searchParams.get(SHELL_SERVER_BASE_URL_PARAM)).toBe("https://remote.example.com");
    expect(parsedUrl.searchParams.get(SHELL_TOKEN_PARAM)).toBe("daemon-token");

    expect(parseRemoteShellLaunchFromUrl(launchUrl)).toEqual({
      shellKind: "desktop",
      shellMode: "remote",
      profileId: "profile_1",
      serverBaseUrl: "https://remote.example.com",
      serverLabel: "Remote A",
      token: "daemon-token",
      capabilities: { canOpenConnectionManager: true },
    });
  });

  it("rejects malformed or partial remote launch data", async () => {
    const { parseRemoteShellLaunchFromUrl } = await loadShellContextModule();

    expect(
      parseRemoteShellLaunchFromUrl(
        "https://remote.example.com/?shellKind=desktop&shellMode=remote&profileId=abc",
      ),
    ).toBeNull();

    expect(
      parseRemoteShellLaunchFromUrl(
        "https://remote.example.com/?shellKind=desktop&shellMode=remote&serverBaseUrl=https://remote.example.com",
      ),
    ).toBeNull();

    expect(
      parseRemoteShellLaunchFromUrl(
        "https://remote.example.com/?shellKind=unknown&shellMode=remote&profileId=abc&serverBaseUrl=https://remote.example.com",
      ),
    ).toBeNull();
  });
});

describe("auth helpers", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
  });

  it("captures token from ?token= and cleans URL while preserving other params/hash", async () => {
    window.history.replaceState({}, "", "/dashboard?token=daemon-123&view=board&shellKind=desktop#focus");

    const { getAuthToken } = await loadAuthModule();

    expect(getAuthToken()).toBe("daemon-123");
    expect(window.localStorage.getItem("fn.authToken")).toBe("daemon-123");
    expect(`${window.location.pathname}${window.location.search}${window.location.hash}`).toBe(
      "/dashboard?view=board&shellKind=desktop#focus",
    );
  });

  it("appends fn_token for same-origin API URLs and same-host websocket URLs", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-abc");

    const { appendTokenQuery, QUERY_TOKEN_PARAM } = await loadAuthModule();

    expect(appendTokenQuery("/api/tasks?limit=1")).toBe(
      `/api/tasks?limit=1&${QUERY_TOKEN_PARAM}=daemon-abc`,
    );

    const wsUrl = `ws://${window.location.host}/api/events`;
    expect(appendTokenQuery(wsUrl)).toBe(`${wsUrl}?${QUERY_TOKEN_PARAM}=daemon-abc`);
  });

  it("does not append fn_token for cross-origin URLs", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-abc");

    const { appendTokenQuery } = await loadAuthModule();

    const externalOAuth = "https://auth.provider.example/oauth/start?client_id=test";
    expect(appendTokenQuery(externalOAuth)).toBe(externalOAuth);
  });

  it("withTokenHeader adds bearer token without overwriting explicit Authorization", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-xyz");

    const { withTokenHeader } = await loadAuthModule();

    const merged = new Headers(withTokenHeader({ "X-Test": "1" }));
    expect(merged.get("Authorization")).toBe("Bearer daemon-xyz");
    expect(merged.get("X-Test")).toBe("1");

    const explicit = new Headers(withTokenHeader({ Authorization: "Bearer pre-signed" }));
    expect(explicit.get("Authorization")).toBe("Bearer pre-signed");
  });

  it("returns original headers when no token is available", async () => {
    const { withTokenHeader } = await loadAuthModule();

    const original = { "X-Test": "no-token" };
    expect(withTokenHeader(original)).toBe(original);
  });
});

describe("installAuthFetch", () => {
  const originalFetch = window.fetch;

  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    window.fetch = originalFetch;
    delete (window as Window & { __fnAuthFetchInstalled?: boolean }).__fnAuthFetchInstalled;
  });

  it("injects Authorization only for same-origin /api requests", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-token");
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      return new Response(JSON.stringify({ auth: headers.get("Authorization") }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    });
    window.fetch = fetchSpy as unknown as typeof window.fetch;

    const { installAuthFetch } = await loadAuthModule();
    installAuthFetch();

    const apiResponse = await fetch("/api/tasks");
    expect(await apiResponse.json()).toEqual({ auth: "Bearer daemon-token" });

    await fetch("https://example.com/api/tasks");
    const crossOriginHeaders = new Headers(fetchSpy.mock.calls[1]?.[1]?.headers);
    expect(crossOriginHeaders.get("Authorization")).toBeNull();
  });

  it("fires the daemon auth recovery signal only for daemon auth 401 payloads and dedupes repeats", async () => {
    window.localStorage.setItem("fn.authToken", "stale-token");
    window.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({ error: "Unauthorized", message: "Valid bearer token required" }),
        {
          status: 401,
          headers: { "content-type": "application/json" },
        },
      );
    }) as unknown as typeof window.fetch;

    const { installAuthFetch, AUTH_TOKEN_RECOVERY_REQUIRED_EVENT } = await loadAuthModule();
    installAuthFetch();

    const eventHandler = vi.fn();
    window.addEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, eventHandler);

    const first = await fetch("/api/tasks");
    expect(await first.json()).toEqual({ error: "Unauthorized", message: "Valid bearer token required" });
    await vi.waitFor(() => {
      expect(eventHandler).toHaveBeenCalledTimes(1);
    });

    await fetch("/api/tasks?next=1");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(eventHandler).toHaveBeenCalledTimes(1);

    window.removeEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, eventHandler);
  });

  it("reports daemon-auth failures through the getter and clears it with token changes", async () => {
    window.fetch = vi.fn(async () => new Response(
      JSON.stringify({ error: "Unauthorized", message: "Valid bearer token required" }),
      { status: 401, headers: { "content-type": "application/json" } },
    )) as unknown as typeof window.fetch;

    const {
      AUTH_TOKEN_RECOVERY_REQUIRED_EVENT,
      clearAuthToken,
      hasDaemonAuthFailure,
      installAuthFetch,
      setAuthToken,
    } = await loadAuthModule();
    installAuthFetch();

    const waitForRecovery = () => new Promise<void>((resolve) => {
      const handleRecovery = () => {
        window.removeEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, handleRecovery);
        resolve();
      };
      window.addEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, handleRecovery);
    });

    const firstRecovery = waitForRecovery();
    await fetch("/api/tasks");
    await firstRecovery;
    expect(hasDaemonAuthFailure()).toBe(true);

    setAuthToken("replacement-token");
    expect(hasDaemonAuthFailure()).toBe(false);

    const secondRecovery = waitForRecovery();
    await fetch("/api/tasks?retry=1");
    await secondRecovery;
    expect(hasDaemonAuthFailure()).toBe(true);

    clearAuthToken();
    expect(hasDaemonAuthFailure()).toBe(false);
  });

  it("fires recovery only for the exact daemon-auth 401 shape on same-origin /api requests", async () => {
    window.localStorage.setItem("fn.authToken", "stale-token");
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
      const payload = url.includes("project-auth")
        ? { error: "Unauthorized", message: "Project auth required" }
        : { error: "Unauthorized", message: "Valid bearer token required" };

      return new Response(JSON.stringify(payload), {
        status: 401,
        headers: { "content-type": "application/json" },
      });
    });
    window.fetch = fetchSpy as unknown as typeof window.fetch;

    const { installAuthFetch, AUTH_TOKEN_RECOVERY_REQUIRED_EVENT } = await loadAuthModule();
    installAuthFetch();

    const eventHandler = vi.fn();
    window.addEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, eventHandler);

    await fetch("https://example.com/api/tasks");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(eventHandler).not.toHaveBeenCalled();

    const projectAuthResponse = await fetch("/api/project-auth");
    expect(await projectAuthResponse.json()).toEqual({ error: "Unauthorized", message: "Project auth required" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(eventHandler).not.toHaveBeenCalled();

    const daemonAuthResponse = await fetch("/api/tasks");
    expect(await daemonAuthResponse.json()).toEqual({ error: "Unauthorized", message: "Valid bearer token required" });
    await vi.waitFor(() => {
      expect(eventHandler).toHaveBeenCalledTimes(1);
    });

    window.removeEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, eventHandler);
  });

  it("is idempotent and only installs one fetch wrapper", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-token");
    const fetchSpy = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => new Response("ok", { status: 200 }));
    window.fetch = fetchSpy as unknown as typeof window.fetch;

    const { installAuthFetch } = await loadAuthModule();
    installAuthFetch();
    installAuthFetch();

    await fetch("/api/tasks");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(new Headers(fetchSpy.mock.calls[0]?.[1]?.headers).get("Authorization")).toBe("Bearer daemon-token");
  });
});

/*
FNXC:AuthTokenRecovery 2026-12-11-23:24:
Cold-start regression suite for the recovery-latch resolution seam. Measured defect (2026-12-11,
headless Chrome, fresh profile, valid ?token= URL): a boot 401 latched the blocking recovery wall
and no later authenticated success ever cleared it, so the wall outlived the failure while the
session was fully authenticated. The invariant these tests pin: the wall closes exactly when a
token-bearing same-origin /api/* response is ok — never on a token-less public success, never on
a cross-origin response — and re-arms on the next protected 401.
*/
describe("recovery latch resolution (cold-start race)", () => {
  const daemonAuth401 = () =>
    new Response(
      JSON.stringify({ error: "Unauthorized", message: "Valid bearer token required" }),
      { status: 401, headers: { "content-type": "application/json" } },
    );

  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, "/", "/");
    window.fetch = vi.fn();
    delete (window as Window & { __fnAuthFetchInstalled?: boolean }).__fnAuthFetchInstalled;
  });

  it("clears a latched failure and announces resolution on a token-bearing authenticated success", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-token");
    let calls = 0;
    window.fetch = vi.fn(async () => {
      calls += 1;
      return calls === 1 ? daemonAuth401() : new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as unknown as typeof window.fetch;

    const {
      installAuthFetch,
      hasDaemonAuthFailure,
      AUTH_TOKEN_RECOVERY_REQUIRED_EVENT,
      AUTH_TOKEN_RECOVERY_RESOLVED_EVENT,
    } = await loadAuthModule();
    installAuthFetch();

    const required = vi.fn();
    const resolved = vi.fn();
    window.addEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, required);
    window.addEventListener(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT, resolved);

    await fetch("/api/tasks");
    await vi.waitFor(() => {
      expect(required).toHaveBeenCalledTimes(1);
      expect(hasDaemonAuthFailure()).toBe(true);
    });

    await fetch("/api/tasks?page=2");
    // The clear runs synchronously inside the patched fetch's then-chain, so the
    // awaited fetch resolving is already the proof the latch is retired.
    expect(hasDaemonAuthFailure()).toBe(false);
    expect(resolved).toHaveBeenCalledTimes(1);

    window.removeEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, required);
    window.removeEventListener(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT, resolved);
  });

  it("does not clear the latch on a token-less public success (bare start stays walled)", async () => {
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return url.includes("/api/health")
        ? new Response(JSON.stringify({ status: "ok" }), { status: 200 })
        : daemonAuth401();
    }) as unknown as typeof window.fetch;
    window.fetch = fetchSpy;

    const {
      installAuthFetch,
      hasDaemonAuthFailure,
      AUTH_TOKEN_RECOVERY_REQUIRED_EVENT,
      AUTH_TOKEN_RECOVERY_RESOLVED_EVENT,
    } = await loadAuthModule();
    installAuthFetch();

    const required = vi.fn();
    const resolved = vi.fn();
    window.addEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, required);
    window.addEventListener(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT, resolved);

    await fetch("/api/tasks");
    await vi.waitFor(() => {
      expect(required).toHaveBeenCalledTimes(1);
    });

    await fetch("/api/health");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasDaemonAuthFailure()).toBe(true);
    expect(resolved).not.toHaveBeenCalled();

    window.removeEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, required);
    window.removeEventListener(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT, resolved);
  });

  it("does not clear the latch on a cross-origin success", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-token");
    const fetchSpy = vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      return url.startsWith("https://example.com")
        ? new Response(JSON.stringify({ ok: true }), { status: 200 })
        : daemonAuth401();
    }) as unknown as typeof window.fetch;
    window.fetch = fetchSpy;

    const { installAuthFetch, hasDaemonAuthFailure } = await loadAuthModule();
    installAuthFetch();

    await fetch("/api/tasks");
    await vi.waitFor(() => {
      expect(hasDaemonAuthFailure()).toBe(true);
    });

    await fetch("https://example.com/api/tasks");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(hasDaemonAuthFailure()).toBe(true);
  });

  it("re-arms the recovery signal after a resolved latch meets a fresh protected 401", async () => {
    window.localStorage.setItem("fn.authToken", "daemon-token");
    let calls = 0;
    window.fetch = vi.fn(async () => {
      calls += 1;
      if (calls === 2) return new Response(JSON.stringify({ ok: true }), { status: 200 });
      return daemonAuth401();
    }) as unknown as typeof window.fetch;

    const {
      installAuthFetch,
      hasDaemonAuthFailure,
      AUTH_TOKEN_RECOVERY_REQUIRED_EVENT,
      AUTH_TOKEN_RECOVERY_RESOLVED_EVENT,
    } = await loadAuthModule();
    installAuthFetch();

    const required = vi.fn();
    const resolved = vi.fn();
    window.addEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, required);
    window.addEventListener(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT, resolved);

    await fetch("/api/tasks"); // 401 → latch
    await vi.waitFor(() => {
      expect(required).toHaveBeenCalledTimes(1);
    });

    await fetch("/api/tasks?p=2"); // 200 → resolve
    expect(hasDaemonAuthFailure()).toBe(false);
    expect(resolved).toHaveBeenCalledTimes(1);

    await fetch("/api/tasks?p=3"); // 401 → re-latch
    await vi.waitFor(() => {
      expect(required).toHaveBeenCalledTimes(2);
      expect(hasDaemonAuthFailure()).toBe(true);
    });

    window.removeEventListener(AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, required);
    window.removeEventListener(AUTH_TOKEN_RECOVERY_RESOLVED_EVENT, resolved);
  });
});

/*
FNXC:DashboardLiveTransport 2026-12-17-16:20:
RUFU-1192 Step 6 — the auth posture stops swallowing the answer. The fetch-level detector used to
return with no signal for a 401 whose content-type was not application/json and for every non-401
status; behind Traefik + oauth2-proxy those shapes (proxy redirect, inline login shell, non-JSON
401) are exactly the session-loss evidence the live-transport banner must show. These tests pin
the routing: proxy shapes reach the shared authority, the daemon-exact 401 JSON still opens ONLY
the token-recovery latch, and an endpoint-scoped JSON 401 (not the daemon payload) accuses no
session at all.
*/
describe("live-transport authority routing (RUFU-1192 Step 6)", () => {
  // One resetModules generation so auth.ts and the authority share the same
  // module instances (a second resetModules would fork the registry).
  async function loadAuthAndTransportModules() {
    vi.resetModules();
    const [auth, health] = await Promise.all([
      import("../auth"),
      import("../utils/live-transport-health"),
    ]);
    return { auth, health };
  }

  beforeEach(() => {
    window.localStorage.clear();
    window.history.replaceState({}, "", "/");
    delete (window as Window & { __fnAuthFetchInstalled?: boolean }).__fnAuthFetchInstalled;
  });

  it("routes a non-JSON 401 to the authority and does NOT raise the token-recovery latch", async () => {
    window.fetch = vi.fn(async () =>
      new Response("<html>login</html>", { status: 401, headers: { "content-type": "text/html" } }),
    ) as unknown as typeof window.fetch;

    const { auth, health } = await loadAuthAndTransportModules();
    health.__resetLiveTransportHealthForTests();
    auth.installAuthFetch();

    const recoveryHandler = vi.fn();
    window.addEventListener(auth.AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, recoveryHandler);

    const response = await fetch("/api/tasks");
    expect(response.status).toBe(401);
    await vi.waitFor(() => {
      expect(health.getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(auth.hasDaemonAuthFailure()).toBe(false);
    expect(recoveryHandler).not.toHaveBeenCalled();

    window.removeEventListener(auth.AUTH_TOKEN_RECOVERY_REQUIRED_EVENT, recoveryHandler);
  });

  it("raises the proxy class for an opaqueredirect response to an /api fetch", async () => {
    // redirect: "manual" surfaces a proxy 302 to the IdP as this filtered shape;
    // jsdom does not construct it natively, so fabricate it like the probe tests do.
    window.fetch = vi.fn(async () =>
      ({ status: 0, type: "opaqueredirect", headers: new Headers(), redirected: false }) as Response,
    ) as unknown as typeof window.fetch;

    const { auth, health } = await loadAuthAndTransportModules();
    health.__resetLiveTransportHealthForTests();
    auth.installAuthFetch();

    await fetch("/api/tasks");
    await vi.waitFor(() => {
      expect(health.getLiveTransportHealth()?.classification).toBe("proxy-session-lost");
    });
    expect(auth.hasDaemonAuthFailure()).toBe(false);
  });

  it("raises nothing for a normal 200 JSON /api response", async () => {
    window.fetch = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    ) as unknown as typeof window.fetch;

    const { auth, health } = await loadAuthAndTransportModules();
    health.__resetLiveTransportHealthForTests();
    auth.installAuthFetch();

    await fetch("/api/tasks");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(health.getLiveTransportHealth()).toBeNull();
    expect(auth.hasDaemonAuthFailure()).toBe(false);
  });

  it("stays silent for an endpoint-scoped JSON 401 (not a session accusation)", async () => {
    window.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: "Unauthorized", message: "Project auth required" }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof window.fetch;

    const { auth, health } = await loadAuthAndTransportModules();
    health.__resetLiveTransportHealthForTests();
    auth.installAuthFetch();

    await fetch("/api/project-auth");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(health.getLiveTransportHealth()).toBeNull();
    expect(auth.hasDaemonAuthFailure()).toBe(false);
  });

  it("keeps the daemon-exact 401 JSON on the token-recovery latch only", async () => {
    window.fetch = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: "Unauthorized", message: "Valid bearer token required" }),
        { status: 401, headers: { "content-type": "application/json" } },
      ),
    ) as unknown as typeof window.fetch;

    const { auth, health } = await loadAuthAndTransportModules();
    health.__resetLiveTransportHealthForTests();
    auth.installAuthFetch();

    await fetch("/api/tasks");
    await vi.waitFor(() => {
      expect(auth.hasDaemonAuthFailure()).toBe(true);
    });
    // The daemon's own 401 is the token-recovery page's subject, not the
    // transport banner's: the authority stays clear on this shape.
    expect(health.getLiveTransportHealth()).toBeNull();
  });
});
