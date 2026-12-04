import { describe, expect, it, vi } from "vitest";
import {
  classifyStashTransportFailure,
  deleteStashChatSession,
  deleteStashChatSessions,
  getStashReadOutcome,
  queryStashEvents,
  STASH_SCOPE_HEADER,
  StashMemoryBackend,
  stashRequestHeaders,
  stashScopeHeaderValue,
  type StashHttpClient,
} from "../memory/memory-backend-stash.js";

/**
 * FNXC:StashProjectScope 2026-12-03-16:05 (RUFU-1154):
 * The contract STAS-494 sanctions is ONE header, `X-Stash-Scope: <workspace uuid>`, on EVERY request.
 * Three things had to be pinned rather than described, because each is a failure mode the card named:
 *  - a read scoped and a write unscoped splits one project's memory across two Stash stores;
 *  - a 403 that silently falls back to the personal read domain looks healthy while it hides the project's
 *    own memory, which is why the refusal is terminal and gets its own code (`refused-scope`);
 *  - an unset scope must stay byte-identical to the pre-scope wire, so the header is ABSENT, not empty.
 *
 * No sockets: the header is asserted through `stashRequestHeaders`, and the plumbing through the
 * injectable `StashHttpClient`, whose fourth argument is the scope by contract.
 *
 * FNXC:StashDualReadLane 2026-12-04-16:18 (RUFU-1348) widened this file's headline claim, and the widening
 * is stated rather than hidden: "every request carries the scope" was true while a scoped project had one
 * read path. It is no longer true, because the pre-scope corpus lives in the personal domain and a scoped
 * read alone answers "nothing was ever stored" about millions of stored rows. What stays absolute, and is
 * what these tests now pin, is narrower and stronger: writes NEVER travel without the scope, the scoped
 * lane is asked BEFORE any header-less request exists, and a header-less call is always a read.
 */

const SCOPE = "8f2a1c6e-4f5b-4a3d-9d21-7b0c1e5f6a44";
const KEY = "stash-key-under-test";

function recorder(reply: () => unknown = () => ({ results: [] })) {
  const calls: Array<{ path: string; method: string; scope?: string }> = [];
  const http: StashHttpClient = async (path, method, _payload, scopeUserId) => {
    calls.push({ path: String(path), method: String(method), scope: scopeUserId });
    return reply();
  };
  return { calls, http };
}

function backendUnder(opts: { scopeUserId?: string; http: StashHttpClient; baseUrl: string }) {
  return new StashMemoryBackend({
    baseUrl: opts.baseUrl,
    apiKey: KEY,
    scopeUserId: opts.scopeUserId,
    httpClient: opts.http,
  });
}

describe("the sanctioned scope header is rendered once, byte-exact", () => {
  it("names the header exactly as STAS-494 sanctions it, on a read", () => {
    const headers = stashRequestHeaders({ apiKey: KEY, hasBody: false, scopeUserId: SCOPE });
    expect(headers[STASH_SCOPE_HEADER]).toBe(SCOPE);
    expect(headers["Accept"]).toBe("application/json");
    expect(headers["Content-Type"]).toBeUndefined();
  });

  it("sends it on a write too, beside the JSON body header", () => {
    const headers = stashRequestHeaders({ apiKey: KEY, hasBody: true, scopeUserId: SCOPE });
    expect(headers[STASH_SCOPE_HEADER]).toBe(SCOPE);
    expect(headers["Content-Type"]).toBe("application/json");
  });

  it("omits the header entirely when no scope is configured — an empty value is a different request", () => {
    for (const unset of [undefined, "", "   "]) {
      const headers = stashRequestHeaders({ apiKey: KEY, hasBody: false, scopeUserId: unset });
      expect(STASH_SCOPE_HEADER in headers).toBe(false);
    }
  });

  it("trims a pasted UUID and refuses a value that could carry another header", () => {
    expect(stashScopeHeaderValue(`  ${SCOPE}\n`)).toBe(SCOPE);
    expect(stashScopeHeaderValue(`${SCOPE}\r\nX-Stash-Scope: ${SCOPE}`)).toBeUndefined();
    expect(stashScopeHeaderValue(`${SCOPE}\0`)).toBeUndefined();
    expect(stashScopeHeaderValue(undefined)).toBeUndefined();
    expect(stashScopeHeaderValue(null)).toBeUndefined();
  });

  it("does not validate UUID shape locally, so a malformed value reaches its 400", () => {
    // A local UUID check would either refuse a legitimate format or drop the header and fall back to the
    // personal domain; the server's 400 is the answer that stays distinguishable.
    expect(stashScopeHeaderValue("not-a-uuid")).toBe("not-a-uuid");
  });
});

describe("a scoped project's writes always carry its scope, and its reads carry it first", () => {
  it("passes the scope on the read route, and the only header-less call allowed is the legacy read lane", async () => {
    const { calls, http } = recorder();
    await backendUnder({ http, scopeUserId: SCOPE, baseUrl: "http://stash.read-1" })
      .search("/project", { query: "release checklist", limit: 5 });
    expect(calls.length).toBeGreaterThan(0);
    // RUFU-1348: the scoped lane runs first. A header-less request issued BEFORE it would be the fallback
    // STAS-494 forbids, so order is part of the assertion rather than an implementation detail.
    expect(calls[0].scope).toBe(SCOPE);
    const unscoped = calls.filter((call) => call.scope !== SCOPE);
    expect(unscoped.every((call) => call.method === "GET")).toBe(true);
  });

  it("passes no scope when the setting is unset, byte-identical to the pre-scope seam", async () => {
    const { calls, http } = recorder();
    await backendUnder({ http, baseUrl: "http://stash.read-2" })
      .search("/project", { query: "release checklist", limit: 5 });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.scope === undefined)).toBe(true);
  });

  it("carries the SAME scope on the write as on the scoped read of one backend, which is the split-store pin", async () => {
    const { calls, http } = recorder();
    const backend = backendUnder({ http, scopeUserId: SCOPE, baseUrl: "http://stash.split" });
    await backend.search("/project", { query: "release checklist", limit: 5 });
    await backend.write("/project", "# memory", { projectId: "RUFU-1154", projectName: "Fusion" });

    const read = calls.find((call) => call.method === "GET");
    const write = calls.find((call) => call.method === "POST");
    expect(read).toBeDefined();
    expect(write).toBeDefined();
    // Not "both mostly scoped": a single unscoped WRITE is the defect, and RUFU-1348 did not touch it.
    expect(calls.filter((call) => call.method === "POST" && call.scope !== SCOPE)).toEqual([]);
    const reads = calls.filter((call) => call.method === "GET");
    expect(reads[0].scope).toBe(SCOPE);
    // At most one lane below the scoped one, and it is always a read of the personal domain (RUFU-1348).
    expect(reads.slice(1).every((call) => call.scope === undefined)).toBe(true);
  });

  it("threads the scope through the standalone read and the single-session delete", async () => {
    const readRec = recorder();
    await queryStashEvents("http://stash.standalone", KEY, { sessionId: "s-1" }, readRec.http, SCOPE);
    expect(readRec.calls.every((call) => call.scope === SCOPE)).toBe(true);

    // The single-session delete resolves the row id first (GET), then deletes it — the fake answers the
    // lookup so the assertion can require the DELETE itself to have been scoped, not just the lookup.
    const deleteRec = recorder(() => ({ id: "row-1" }));
    await deleteStashChatSession("http://stash.standalone", KEY, "s-1", deleteRec.http, SCOPE);
    expect(deleteRec.calls.length).toBeGreaterThan(0);
    expect(deleteRec.calls.every((call) => call.scope === SCOPE)).toBe(true);
    expect(deleteRec.calls.some((call) => call.method === "DELETE")).toBe(true);
  });

  it("enumerates a bulk delete under the scope that owns the rows", async () => {
    // An empty page ends the sweep after one request; the assertion is that the LIST itself was scoped,
    // because a delete that enumerates unscoped can only miss the project's own sessions.
    const { calls, http } = recorder(() => ({ events: [], hasMore: false }));
    await deleteStashChatSessions("http://stash.bulk", KEY, ["s-1", "s-2"], { http, scopeUserId: SCOPE });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((call) => call.scope === SCOPE)).toBe(true);
  });
});


describe("a configured scope that cannot be honored refuses rather than falls back", () => {
  it("refuses the read without ever issuing an unscoped request", async () => {
    const { calls, http } = recorder();
    const baseUrl = "http://stash.unusable";
    const backend = backendUnder({ http, scopeUserId: `${SCOPE}\r\nX-Evil: 1`, baseUrl });

    await expect(backend.search("/project", { query: "release checklist", limit: 5 })).resolves.toEqual([]);
    expect(calls).toEqual([]);

    const outcome = getStashReadOutcome(baseUrl);
    expect(outcome?.code).toBe("rejected-request");
    expect(outcome?.scopeRefusal).toBe("format");
    expect(outcome?.scopeIsolation).toBe("scope");
    expect(outcome?.resultCount).toBe(0);
  });

  it("reports a scoped 403 as its own code, once, with no fallback read", async () => {
    const baseUrl = "http://stash.forbidden";
    const calls: Array<{ scope?: string }> = [];
    const http: StashHttpClient = async (_path, _method, _payload, scopeUserId) => {
      calls.push({ scope: scopeUserId });
      throw new Error("Stash returned 403: workspace membership required");
    };
    const backend = backendUnder({ http, scopeUserId: SCOPE, baseUrl });

    await expect(backend.search("/project", { query: "release checklist", limit: 5 })).resolves.toEqual([]);

    const outcome = getStashReadOutcome(baseUrl);
    expect(outcome?.code).toBe("refused-scope");
    expect(outcome?.scopeRefusal).toBe("forbidden");
    // STAS-494: a 403 is a provisioning bug, so nothing retries it — one attempt, not a loop.
    expect(calls.length).toBe(1);
  });

  it("keeps an unscoped 403 in `refused-auth`, where it always was", async () => {
    const baseUrl = "http://stash.auth-only";
    const http: StashHttpClient = async () => { throw new Error("Stash returned 403: bad key"); };
    const backend = backendUnder({ http, baseUrl });

    await backend.search("/project", { query: "release checklist", limit: 5 });
    expect(getStashReadOutcome(baseUrl)?.code).toBe("refused-auth");
  });

  it("classifies the arms without a backend in hand", () => {
    expect(classifyStashTransportFailure(new Error("Stash returned 403: x"), { scopeSent: true })).toBe("refused-scope");
    expect(classifyStashTransportFailure(new Error("Stash returned 403: x"))).toBe("refused-auth");
    expect(classifyStashTransportFailure(new Error("Stash returned 401: x"), { scopeSent: true })).toBe("refused-auth");
    expect(classifyStashTransportFailure(new Error("Stash returned 400: x"), { scopeSent: true })).toBe("rejected-request");
  });
});
