// @vitest-environment node

/*
FNXC:BearerTokenSink 2026-11-23-10:40 (RUFU-687):
Symptom reproduction #5 of RUFU-687. The `FUSION_DEBUG_PLANNING_ROUTES=1` middleware handed
`req.originalUrl` to the structured runtime logger, and `?fn_token=` is an official authentication
channel (`TOKEN_QUERY_PARAM` in `auth-middleware.ts`: EventSource and WS handshakes cannot set an
Authorization header). An operator who turned the diagnostic on to debug planning therefore wrote a
working operator credential into the log sink for every planning request that authenticated by query
string -- the same class of exposure that put 175 `token=<value>` occurrences into one production
`/tmp` watchdog log, one of which authenticated `POST /api/tasks/:id/bypass-review` with HTTP 200.

These cases drive the middleware directly with a piped-stream-shaped sink, which is what the watchdog
provides: stdout appended to a file, no TTY anywhere.
*/

import type { NextFunction, Request, Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createPlanningRouteDiagnosticsMiddleware } from "../server.js";
import type { RuntimeLogContext, RuntimeLogLevel, RuntimeLogSink } from "../runtime-logger.js";
import { createRuntimeLogger, resetRuntimeLogSink, setRuntimeLogSink } from "../runtime-logger.js";

const KNOWN_CREDENTIAL = "fn_aaaabbbbccccddddeeeeffff00001111";

interface CapturedEvent {
  level: RuntimeLogLevel;
  scope: string;
  message: string;
  context?: RuntimeLogContext;
}

let captured: CapturedEvent[] = [];

const captureSink: RuntimeLogSink = (level, scope, message, context) => {
  captured.push({ level, scope, message, context });
};

function makeRequest(overrides: Partial<Request>): Request {
  return {
    method: "GET",
    path: "/x",
    headers: {},
    ...overrides,
  } as Request;
}

beforeEach(() => {
  captured = [];
  setRuntimeLogSink(captureSink);
});

afterEach(() => {
  resetRuntimeLogSink();
  vi.restoreAllMocks();
});

describe("planning route diagnostics middleware", () => {
  it("logs the route without the token query parameter the request authenticated with", () => {
    const middleware = createPlanningRouteDiagnosticsMiddleware(createRuntimeLogger("server").child("planning"));
    const next = vi.fn<NextFunction>();
    const req = makeRequest({
      method: "POST",
      path: "/x",
      originalUrl: `/api/planning/x?fn_token=${KNOWN_CREDENTIAL}`,
      headers: { "content-type": "application/json" },
    });

    middleware(req, {} as Response, next);

    expect(next).toHaveBeenCalledTimes(1);
    expect(captured).toHaveLength(1);
    const context = captured[0]!.context!;
    // The diagnostic keeps its value: method, route and content type all survive.
    expect(context.method).toBe("POST");
    expect(context.path).toBe("/x");
    expect(context.contentType).toBe("application/json");
    // And nothing credential-bearing reaches the sink, in either the value or the parameter name.
    const serialized = JSON.stringify(captured[0]);
    expect(serialized).not.toContain(KNOWN_CREDENTIAL);
    expect(serialized).not.toContain("fn_token");
    expect(Object.keys(context)).not.toContain("originalUrl");
  });

  it("stays silent about a percent-encoded credential in the query string", () => {
    // The browser transport percent-encodes the value, so the encoded form is the shape that arrives.
    const encoded = encodeURIComponent(KNOWN_CREDENTIAL);
    const middleware = createPlanningRouteDiagnosticsMiddleware(createRuntimeLogger("server").child("planning"));
    const req = makeRequest({
      path: "/subtasks",
      originalUrl: `/api/planning/subtasks?fn_token=${encoded}`,
    });

    middleware(req, {} as Response, vi.fn<NextFunction>());

    expect(captured).toHaveLength(1);
    expect(JSON.stringify(captured[0])).not.toContain(KNOWN_CREDENTIAL);
    expect(JSON.stringify(captured[0])).not.toContain(encoded);
    expect(captured[0]!.context!.path).toBe("/subtasks");
  });
});
