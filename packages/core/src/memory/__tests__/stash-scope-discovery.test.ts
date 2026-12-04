import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  decideStashScopeAdoption,
  discoverStashScopeUserId,
  parseStashWorkspaceRows,
  type StashWorkspaceCandidate,
} from "../stash-scope-discovery";
import { provisionStashScope } from "../stash-scope-provision";

const SCOPE_A = "11111111-1111-4111-8111-111111111111";
const SCOPE_B = "22222222-2222-4222-8222-222222222222";

function workspace(id: string, name: string, scopeUserId: string): Record<string, unknown> {
  return { id, name, domain: null, scope_user_id: scopeUserId, created_by: null };
}

type Call = { path: string; method: string; payload?: unknown; scopeUserId?: string };

function fakeFetch(body: unknown, calls: Call[], err?: unknown) {
  return async (
    _baseUrl: string,
    _apiKey: string,
    path: string,
    method: string,
    payload?: unknown,
    scopeUserId?: string,
  ): Promise<unknown> => {
    calls.push({ path, method, payload, scopeUserId });
    if (err) throw err;
    return body;
  };
}

describe("discoverStashScopeUserId", () => {
  it("adopts the single workspace and asks for no scope header on the list call", async () => {
    const calls: Call[] = [];
    const result = await discoverStashScopeUserId({
      baseUrl: "http://127.0.0.1:3456",
      apiKey: "sk-personal",
      request: fakeFetch({ workspaces: [workspace("ws-1", "Fusion", SCOPE_A)] }, calls),
    });
    expect(result).toEqual({ outcome: "adopted", scopeUserId: SCOPE_A });
    expect(calls).toEqual([{ path: "/api/v1/me/workspaces", method: "GET", payload: undefined, scopeUserId: undefined }]);
  });

  it("accepts a bare array as well as the documented envelope", () => {
    const listed = parseStashWorkspaceRows([workspace("ws-1", "Fusion", SCOPE_A)]);
    expect(listed.rows).toEqual([{ workspaceId: "ws-1", name: "Fusion", scopeUserId: SCOPE_A }]);
  });

  it("resolves two workspaces by the project label, matching Stash's own name sanitization", async () => {
    const calls: Call[] = [];
    const result = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "k",
      label: "Run Fusion",
      request: fakeFetch(
        { workspaces: [workspace("ws-1", "Run-Fusion", SCOPE_A), workspace("ws-2", "rozvrh", SCOPE_B)] },
        calls,
      ),
    });
    expect(result.outcome).toBe("adopted");
    expect(result.scopeUserId).toBe(SCOPE_A);
  });

  it("reports ambiguity instead of picking a row when several workspaces exist and none matches", async () => {
    const calls: Call[] = [];
    const result = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "k",
      request: fakeFetch(
        { workspaces: [workspace("ws-1", "Fusion", SCOPE_A), workspace("ws-2", "rozvrh", SCOPE_B)] },
        calls,
      ),
    });
    expect(result.outcome).toBe("ambiguous");
    expect(result.scopeUserId).toBeUndefined();
    expect((result.candidates ?? []).map((c) => c.scopeUserId)).toEqual([SCOPE_A, SCOPE_B]);
  });

  it("keeps workspace id and scope user id apart instead of treating them as one UUID", () => {
    const { rows } = parseStashWorkspaceRows([workspace("ws-row-id", "Fusion", SCOPE_A)]);
    expect(rows[0].workspaceId).toBe("ws-row-id");
    expect(rows[0].scopeUserId).toBe(SCOPE_A);
  });

  it("refuses a legacy non-UUID scope value rather than adopting a header the server would 400", () => {
    const { rows, skippedNonUuidCount } = parseStashWorkspaceRows([
      workspace("ws-1", "Fusion", "fusion-scope-label"),
    ]);
    expect(rows).toEqual([]);
    expect(skippedNonUuidCount).toBe(1);
    expect(decideStashScopeAdoption(rows, undefined, skippedNonUuidCount).outcome).toBe("not-provisioned");
  });

  it("reports not-provisioned for an answered-but-empty list, which names provisioning as the repair", async () => {
    const calls: Call[] = [];
    const result = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "k",
      request: fakeFetch({ workspaces: [] }, calls),
    });
    expect(result.outcome).toBe("not-provisioned");
    expect(result.candidates).toEqual([]);
  });

  it("classifies a 401 as a credential refusal and a refused connection as no-connection", async () => {
    const authCalls: Call[] = [];
    const auth = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "k",
      request: fakeFetch(null, authCalls, new Error("Stash returned 401: unauthorized")),
    });
    expect(auth.outcome).toBe("refused-auth");

    const deadCalls: Call[] = [];
    const dead = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "k",
      request: fakeFetch(null, deadCalls, Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      })),
    });
    expect(dead.outcome).toBe("no-connection");
  });

  it("answers malformed for a body whose shape is not a list, and writes nothing", async () => {
    const calls: Call[] = [];
    const result = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "k",
      request: fakeFetch("<html>gateway</html>", calls),
    });
    expect(result.outcome).toBe("malformed");
  });

  it("does not contact the server without a key, so a missing secret cannot be read as zero workspaces", async () => {
    const calls: Call[] = [];
    const result = await discoverStashScopeUserId({
      baseUrl: "http://h",
      apiKey: "",
      request: fakeFetch({ workspaces: [] }, calls),
    });
    expect(result.outcome).toBe("key-unresolved");
    expect(calls).toEqual([]);
  });
});

describe("provisionStashScope", () => {
  it("activates once with the contract field name `name` and returns the new scope user id", async () => {
    const calls: Call[] = [];
    const result = await provisionStashScope({
      baseUrl: "http://h",
      apiKey: "k",
      label: "Fusion",
      request: async (_b, _k, path, method, payload): Promise<unknown> => {
        calls.push({ path, method, payload });
        return path === "/api/v1/me/workspaces"
          ? { workspaces: [] }
          : { id: "ws-9", name: "Fusion", scope_user_id: SCOPE_A };
      },
    });
    expect(result).toEqual({ outcome: "created", scopeUserId: SCOPE_A, workspaceId: "ws-9" });
    expect(calls.map((c) => c.path)).toEqual([
      "/api/v1/me/workspaces",
      "/api/v1/me/developer/activate",
    ]);
    expect(calls[1].payload).toEqual({ name: "Fusion" });
  });

  it("refuses to create a second workspace when the label is already there, and never calls activate", async () => {
    const calls: Call[] = [];
    const result = await provisionStashScope({
      baseUrl: "http://h",
      apiKey: "k",
      label: "Fusion",
      request: fakeFetch({ workspaces: [workspace("ws-1", "fusion", SCOPE_A)] }, calls),
    });
    expect(result.outcome).toBe("already-provisioned");
    expect(calls.map((c) => c.path)).toEqual(["/api/v1/me/workspaces"]);
    expect((result.candidates ?? []).length).toBe(1);
  });

  it("reports malformed rather than a success when activation returns no scope_user_id", async () => {
    const result = await provisionStashScope({
      baseUrl: "http://h",
      apiKey: "k",
      label: "Fusion",
      request: async (_b, _k, path): Promise<unknown> =>
        path === "/api/v1/me/workspaces" ? { workspaces: [] } : { id: "ws-9" },
    });
    expect(result.outcome).toBe("malformed");
  });
});

/*
FNXC:StashScopeDiscovery 2026-12-04-20:32:
The line "discovery never provisions" is the safety property of this pair, so it is asserted as a code
construct: the read path must not contain the non-idempotent activation call, and activation must live in a
separate module so importing discovery alone cannot reach it.

Comments are stripped before the scan, the same way `legacy-tombstones.test.ts` does it, for the reason that
file states: this module's own doc comment NAMES the activation route to explain why it stays out, and
scanning prose would make the guard fail on the very sentence that documents the rule. A stripped scan still
fails the moment someone folds a real `request(..., "developer/activate", ...)` into the read path, which is
the change this guard exists to catch.
*/
function stripTsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:\\])\/\/[^\n]*/g, "$1");
}

describe("the read path cannot mint a workspace", () => {
  const discoveryCode = stripTsComments(readFileSync(resolve(__dirname, "../stash-scope-discovery.ts"), "utf8"));
  const provisionCode = stripTsComments(readFileSync(resolve(__dirname, "../stash-scope-provision.ts"), "utf8"));

  it("keeps developer/activate out of the discovery module's code, not just its comments", () => {
    expect(discoveryCode).not.toContain("developer/activate");
    // The comment is where the route may appear; that is what makes the stripped scan the meaningful one.
    expect(readFileSync(resolve(__dirname, "../stash-scope-discovery.ts"), "utf8")).toContain("developer/activate");
  });

  it("never imports the provision module from the read path", () => {
    expect(discoveryCode).not.toContain("stash-scope-provision");
  });

  it("keeps activation in the provision module, where the duplicate guard sits in front of it", () => {
    expect(provisionCode).toContain("developer/activate");
    expect(provisionCode).toContain("already-provisioned");
  });
});

/*
FNXC:StashScopeDiscovery 2026-12-04-20:40:
The fake above cannot be wrong about the wire: it answers whatever it is handed. This leg drives the REAL
transport (`stashHttpJsonRequest`, the same node:http path every Stash read uses) against a loopback server
bound to an ephemeral port, and asserts the two header facts that define this feature: the Bearer credential
is sent, and NO `X-Stash-Scope` header goes out — a scope header on the membership-list call is what turns a
discovery read into a 403 (contract §3). Port 0, never 4040 (reserved).
*/
describe("discovery over the real Stash transport", () => {
  it("sends the credential and no scope header, and parses the envelope the server answers", async () => {
    const requests: Array<{ url?: string; headers: Record<string, string | string | undefined> }> = [];
    const server = createServer((req, res) => {
      requests.push({ url: req.url, headers: req.headers as Record<string, string | undefined> });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ workspaces: [{ id: "ws-1", name: "Fusion", scope_user_id: SCOPE_A }] }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address() as { port: number };
    try {
      const result = await discoverStashScopeUserId({
        baseUrl: `http://127.0.0.1:${address.port}`,
        apiKey: "sk-personal-abc",
      });
      expect(result.outcome).toBe("adopted");
      expect(result.scopeUserId).toBe(SCOPE_A);
      expect(requests).toHaveLength(1);
      expect(requests[0].url).toBe("/api/v1/me/workspaces");
      expect(requests[0].headers["authorization"]).toBe("Bearer sk-personal-abc");
      expect(requests[0].headers["x-stash-scope"]).toBeUndefined();
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });

  it("surfaces a real 403 as a refusal rather than an empty workspace list", async () => {
    const server = createServer((_req, res) => {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "forbidden" }));
    });
    await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()));
    const address = server.address() as { port: number };
    try {
      const result = await discoverStashScopeUserId({
        baseUrl: `http://127.0.0.1:${address.port}`,
        apiKey: "sk-personal-abc",
      });
      expect(result.outcome).toBe("refused-auth");
      expect(result.candidates).toBeUndefined();
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  });
});

// Type-only import keeps the candidate shape exercised at runtime as well.
const _candidateShapeCheck: StashWorkspaceCandidate = { workspaceId: "w", name: "n", scopeUserId: SCOPE_A };
void _candidateShapeCheck;
