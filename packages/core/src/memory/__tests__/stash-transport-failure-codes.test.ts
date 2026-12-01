/**
 * RUFU-1160 — one refused Stash read, five separable conditions, five different answers.
 *
 * Why this file exists: `classifyStashTransportFailure` returned `unreachable` for EVERY rejection
 * carrying no status digits, and the transport's own 10 s bound rejected with a bare
 * `Error("Stash request timed out")`. So "the server answered later than the bound" and "nothing
 * answered the connection at all" — opposite failures whose repairs are opposite (lengthen/narrow the
 * request vs fix `stashUrl`) — produced one identical row, and 78 such rows across three projects in
 * seven days could not name the knob. One case per condition is asserted here, each driven through a
 * REAL read entry point (`search()` / `read()` / `exists()`), because the recording happens in those
 * catches and a classifier-only test would not prove the pipeline attributes the lane correctly.
 *
 * The honesty rule under test is NOT "every refusal gets a cause". It is "a code may name only a cause
 * the software observed": Cases D and E are refusals with no evidence and must land in the residual
 * `unreachable`, and `no-connection` must be unreachable by absence — it exists only when a
 * connection-establishment error code is actually present on the rejection. Case C is the shipped
 * witness for why that matters: an empty-body 2xx resolves `null`, and a cause-by-absence mapping
 * would report a server that REPLIED 200 as "nothing is listening at this address".
 *
 * No case waits on a wall clock (AGENTS: Do Not Add Slow Tests): the bound is expired by emitting the
 * transport's own timeout event on a faked request, and Case A gets a real `ECONNREFUSED` from the
 * operating system by connecting to a port that was just closed.
 */
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  StashMemoryBackend,
  STASH_REQUEST_TIMEOUT_MS,
  STASH_READ_ENDPOINTS,
  STASH_READ_OUTCOME_CODES,
  STASH_READ_REFUSAL_AUDIT_REFRESH_FLOOR_MS,
  STASH_READ_REFUSAL_MUTATION_TYPE,
  STASH_READ_SCOPE_OUTCOMES,
  STASH_TRANSPORT_CONNECTION_ERROR_CODES,
  STASH_TRANSPORT_TIMEOUT_ERROR_CODES,
  StashRequestTimeoutError,
  classifyStashTransportFailure,
  getStashReadOutcome,
  reportStashReadOutcome,
  __resetStashReadDiagnosticsForTests,
  __resetStashReadAuditDedupeForTests,
  __resetVectorCapabilityCacheForTests,
} from "../memory-backend-stash.js";

/** A credential that must never appear in a row, a warn line, or a message the record could carry. */
const RESOLVED_SECRET = "resolved-stash-key-rufu-1160";
/** A response body that must never reach a record if a 2xx body ever becomes unparseable-on-shape. */
const BODY_MARKER = "MARKER-body-must-never-enter-a-record";
/** A rejection sentence that must never reach a record either. */
const TRANSPORT_SENTENCE = "socket exploded while reading stash";

// ── fake node:http seam (the only seam that can expire the bound without waiting for it) ──────────

type CapturedRequest = {
  options: http.RequestOptions;
  cb?: (res: http.IncomingMessage) => void;
  req: { emit: (event: string, arg?: unknown) => boolean };
};

function fakeIncoming(statusCode: number, body: string): http.IncomingMessage {
  const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
  const incoming = {
    statusCode,
    setEncoding: () => {},
    on(event: string, cb: (arg?: unknown) => void) {
      (listeners[event] ||= []).push(cb);
      return incoming;
    },
    headers: {},
  } as unknown as http.IncomingMessage;
  setImmediate(() => {
    (listeners["data"] ?? []).forEach((cb) => cb(Buffer.from(body, "utf-8")));
    (listeners["end"] ?? []).forEach((cb) => cb());
  });
  return incoming;
}

/**
 * Replace `http.request` with a recorder. Returns the capture list so a test can answer the request
 * (Case C) or drive the transport's own events (Case B) instead of waiting on either.
 */
function installFakeHttpRequest(): CapturedRequest[] {
  const captured: CapturedRequest[] = [];
  vi.spyOn(http, "request").mockImplementation(((
    options: http.RequestOptions,
    cb?: (res: http.IncomingMessage) => void,
  ) => {
    const listeners: Record<string, Array<(arg?: unknown) => void>> = {};
    const req = {
      write: () => true,
      end: () => req,
      on(event: string, listener: (arg?: unknown) => void) {
        (listeners[event] ||= []).push(listener);
        return req;
      },
      emit(event: string, arg?: unknown) {
        (listeners[event] ?? []).forEach((listener) => listener(arg));
        return true;
      },
      destroy: () => undefined,
    };
    captured.push({ options, cb, req });
    return req as unknown as http.ClientRequest;
  }) as unknown as typeof http.request);
  return captured;
}

/** Let the recorded request answer with a real status/body pair through the transport's own parse path. */
async function answer(captured: CapturedRequest[], index: number, statusCode: number, body: string) {
  const entry = captured[index];
  if (!entry) throw new Error(`no request captured at ${index}`);
  if (entry.cb) entry.cb(fakeIncoming(statusCode, body));
  // The fake delivers chunks on the next tick, exactly like a socket would.
  await new Promise((resolve) => setImmediate(resolve));
}

/** One turn of the event loop: enough for the synchronous capture to be observable. */
async function tick() {
  await new Promise((resolve) => setImmediate(resolve));
}

function backend(baseUrl: string, apiKey = RESOLVED_SECRET) {
  return new StashMemoryBackend({ baseUrl, apiKey });
}

// ── Case A: nothing is listening (a real ECONNREFUSED from the operating system) ─────────────────

/** Bind a loopback listener, learn its port, close it, and hand back an address nothing holds. */
async function closedLoopbackBaseUrl(): Promise<string> {
  const server = http.createServer(() => undefined);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  return `http://127.0.0.1:${port}`;
}

// ── audit / log capture (both operator surfaces the card must not leak into) ────────────────────

function captureSink() {
  const rows: Array<Record<string, unknown>> = [];
  const warnLines: string[] = [];
  const host = {
    recordRunAuditEvent: (input: Record<string, unknown>) => {
      rows.push(input);
      return undefined;
    },
  };
  const log = { warn: (message: string) => { warnLines.push(message); } };
  return { rows, warnLines, host, log };
}

beforeEach(() => {
  __resetStashReadDiagnosticsForTests();
  __resetStashReadAuditDedupeForTests();
  __resetVectorCapabilityCacheForTests();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("RUFU-1160: the stash transport failure code split", () => {
  describe("Case A: nothing answered the connection", () => {
    it("records no-connection for a real ECONNREFUSED reached through search()", async () => {
      const baseUrl = await closedLoopbackBaseUrl();
      const results = await backend(baseUrl).search("/proj", { query: "alpha", limit: 5 });

      expect(results).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("no-connection");
      // Fail-closed return values are unchanged by the split.
      const read = await backend(baseUrl).read("/proj");
      expect(read).toEqual({ content: "", exists: false, backend: "stash" });
    });

    it("records no-connection for an ECONNREFUSED-carrying rejection through the fake seam", async () => {
      const baseUrl = "http://127.0.0.1:3499";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      const err = Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:3499"), { code: "ECONNREFUSED" });
      captured[0]!.req.emit("error", err);
      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("no-connection");
    });

    it("is a member of both the closed code set and the allowlist the arm reads", () => {
      expect(STASH_READ_OUTCOME_CODES).toContain("no-connection");
      expect(STASH_TRANSPORT_CONNECTION_ERROR_CODES).toContain("ECONNREFUSED");
      // Tight by design: a severed connection proves a connection EXISTED, so it is not this arm.
      expect(STASH_TRANSPORT_CONNECTION_ERROR_CODES).not.toContain("ECONNRESET");
      expect(STASH_TRANSPORT_CONNECTION_ERROR_CODES).not.toContain("ECONNABORTED");
      expect(STASH_TRANSPORT_TIMEOUT_ERROR_CODES).toContain("ETIMEDOUT");
    });

    it("does not record no-connection for a severed connection (ECONNRESET is neither arm)", async () => {
      const baseUrl = "http://127.0.0.1:3498";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[0]!.req.emit("error", Object.assign(new Error("socket closed"), { code: "ECONNRESET" }));
      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("unreachable");
    });
  });

  describe("Case B: the request bound expired", () => {
    it("records timeout when the transport's own bound event fires, and enforces the named constant", async () => {
      const baseUrl = "http://127.0.0.1:3497";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      // The named constant is the number the transport actually passes to node, not just its name.
      expect(captured[0]!.options.timeout).toBe(STASH_REQUEST_TIMEOUT_MS);
      captured[0]!.req.emit("timeout");

      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("timeout");
    });

    it("keeps timeout when the teardown error arrives afterwards (first settle wins)", async () => {
      const baseUrl = "http://127.0.0.1:3496";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[0]!.req.emit("timeout");
      captured[0]!.req.emit("error", Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }));

      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("timeout");
    });

    it("never chooses the timeout arm from message text", async () => {
      const baseUrl = "http://127.0.0.1:3495";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[0]!.req.emit("error", new Error("Stash request timed out"));
      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("unreachable");
    });

    it("records timeout on a code in the timeout allowlist", () => {
      expect(classifyStashTransportFailure(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" })))
        .toBe("timeout");
    });

    it("marks the bound rejection structurally, and keeps the message transient detection matches", () => {
      /*
      The rejection value must carry its own identity because the classifier may not read text, and
      the MESSAGE must stay byte-stable because `packages/engine/src/errors/transient-error-patterns.ts`
      classifies `\brequest timed out\b` for planning/executor retries. Both halves are load-bearing:
      a rename would move the timeout out of the transient bucket far from this file.
      */
      const err = new StashRequestTimeoutError();
      expect(err).toBeInstanceOf(Error);
      expect(classifyStashTransportFailure(err)).toBe("timeout");
      expect(err.message).toBe("Stash request timed out");
      expect(err.message).toMatch(/\brequest timed out\b/i);
      expect(classifyStashTransportFailure(new StashRequestTimeoutError("Stash request timed out")))
        .toBe("timeout");
    });
  });

  describe("Case C: the server answered 200 with nothing usable", () => {
    it("records malformed (never no-connection, never no-match) on the keyword lane", async () => {
      const baseUrl = "http://127.0.0.1:3494";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await answer(captured, 0, 200, "");

      expect(await promise).toEqual([]);
      const code = getStashReadOutcome(baseUrl, "keyword-search")?.code;
      expect(code).toBe("malformed");
      expect(code).not.toBe("no-connection");
      expect(code).not.toBe("no-match");
    });

    it("records malformed under recent-events for an empty body on the recency lane", async () => {
      const baseUrl = "http://127.0.0.1:3493";
      const captured = installFakeHttpRequest();
      // No terms -> the recency route (RUFU-1152), whose own endpoint id must carry the code.
      const promise = backend(baseUrl).search("/proj", { query: "" });
      await answer(captured, 0, 200, "");

      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "recent-events")?.code).toBe("malformed");
    });

    it("records malformed under the read endpoint for a body-less broad read", async () => {
      const baseUrl = "http://127.0.0.1:3492";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).read("/proj");
      await answer(captured, 0, 200, "");

      expect(await promise).toEqual({ content: "", exists: false, backend: "stash" });
      expect(getStashReadOutcome(baseUrl, "read")?.code).toBe("malformed");
    });

    it("treats an answered page with no result list as malformed, not as an empty memory", async () => {
      const baseUrl = "http://127.0.0.1:3491";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await answer(captured, 0, 200, JSON.stringify({ count: 0 }));

      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("malformed");
    });

    it("keeps an EMPTY RESULT ARRAY as the honest no-match answer it always was", async () => {
      const baseUrl = "http://127.0.0.1:3490";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await answer(captured, 0, 200, JSON.stringify({ results: [] }));

      expect(await promise).toEqual([]);
      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("no-match");
    });

    it("leaves the exists() probe's own answer alone: a body-less answer is still no-match", async () => {
      const baseUrl = "http://127.0.0.1:3489";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).exists("/proj");
      await answer(captured, 0, 200, "");

      /*
      `exists()` is a reachability probe, not a data surface, and it reads its own answer:
      `resp !== null`. A 2xx with NO body is therefore its pre-existing "answered, no body" case —
      code `no-match`, value `false` — and the widened `malformed` must not swallow it. The value is
      asserted unchanged (not restated as `true`) because the shipped probe has always answered
      false for a body-less response; this card moves no return value.
      */
      expect(await promise).toBe(false);
      const code = getStashReadOutcome(baseUrl, "exists")?.code;
      expect(code).toBe("no-match");
      expect(code).not.toBe("malformed");
    });

    it("still answers ok/true when the probe's response carries a body", async () => {
      const baseUrl = "http://127.0.0.1:3482";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).exists("/proj");
      await answer(captured, 0, 200, JSON.stringify({ results: [] }));

      expect(await promise).toBe(true);
      expect(getStashReadOutcome(baseUrl, "exists")?.code).toBe("ok");
    });
  });

  describe("Case D: a rejection that proves nothing", () => {
    it("records unreachable - and explicitly NOT no-connection - for a status-less, code-less rejection", async () => {
      const baseUrl = "http://127.0.0.1:3488";
      const failing = new StashMemoryBackend({
        baseUrl,
        apiKey: RESOLVED_SECRET,
        httpClient: async () => { throw new Error(TRANSPORT_SENTENCE); },
      });

      expect(await failing.search("/proj", { query: "alpha" })).toEqual([]);
      const code = getStashReadOutcome(baseUrl, "keyword-search")?.code;
      expect(code).toBe("unreachable");
      expect(code).not.toBe("no-connection");
      expect(await failing.read("/proj")).toEqual({ content: "", exists: false, backend: "stash" });
      expect(await failing.exists("/proj")).toBe(false);
    });
  });

  describe("Case E: the classifier's own residual (the no-guessing witness)", () => {
    it("keeps the exact bodyless TypeError of Case C out of every causal arm", () => {
      expect(classifyStashTransportFailure(new TypeError("Cannot read properties of null (reading 'results')")))
        .toBe("unreachable");
    });

    it("treats a message-only ECONNREFUSED as unattributable: a string is not an error code", () => {
      expect(classifyStashTransportFailure(new Error("ECONNREFUSED"))).toBe("unreachable");
    });

    it("keeps the pre-existing arms where they were", () => {
      const status = (message: string) => new Error(message);
      expect(classifyStashTransportFailure(status("Stash returned 401: x"))).toBe("refused-auth");
      expect(classifyStashTransportFailure(status("Stash returned 403: x"))).toBe("refused-auth");
      expect(classifyStashTransportFailure(status("Stash returned 404: x"))).toBe("refused-capability");
      expect(classifyStashTransportFailure(status("Stash returned 500: x"))).toBe("rejected-request");
      expect(classifyStashTransportFailure(new Error("Invalid JSON response (200): {"))).toBe("malformed");
      expect(classifyStashTransportFailure(new Error("boom"))).toBe("unreachable");
    });
  });

  describe("arm separations the codes exist to provide", () => {
    it("keeps each arm on its own endpoint record", async () => {
      const baseUrl = "http://127.0.0.1:3487";
      const captured = installFakeHttpRequest();
      const promise = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[0]!.req.emit("timeout");
      await promise;

      expect(getStashReadOutcome(baseUrl, "keyword-search")?.code).toBe("timeout");
      // A keyword refusal never fabricates or overwrites another lane's record.
      expect(getStashReadOutcome(baseUrl, "recent-events")).toBeNull();
      expect(getStashReadOutcome(baseUrl, "semantic-search")).toBeNull();
    });

    it("records one row and one warn per arm, and the two transport arms do not share a window", async () => {
      const baseUrl = "http://127.0.0.1:3486";
      const captured = installFakeHttpRequest();
      const slow = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[0]!.req.emit("timeout");
      await slow;

      const b = backend(baseUrl);
      const recent = b.search("/proj", { query: "" });
      await tick();
      captured[1]!.req.emit("error", Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
      await recent;

      const sink = captureSink();
      reportStashReadOutcome(sink.host as never, baseUrl, { log: sink.log, nowMs: 1_700_000_000_000 });

      const codes = sink.rows.map((row) => (row.metadata as Record<string, unknown>).code);
      expect(codes).toContain("timeout");
      expect(codes).toContain("no-connection");
      expect(new Set(codes).size).toBe(2);
      expect(sink.warnLines).toHaveLength(2);
      // Row-worthiness is proven through the only consumer of the row-worthy set: both new arms write.
      expect(sink.rows.every((row) => row.mutationType === STASH_READ_REFUSAL_MUTATION_TYPE)).toBe(true);
    });

    it("still writes a row for the retained unreachable residual, so pre-split queries keep working", async () => {
      const baseUrl = "http://127.0.0.1:3485";
      const failing = new StashMemoryBackend({
        baseUrl,
        apiKey: RESOLVED_SECRET,
        httpClient: async () => { throw new Error(TRANSPORT_SENTENCE); },
      });
      await failing.search("/proj", { query: "alpha" });

      const sink = captureSink();
      reportStashReadOutcome(sink.host as never, baseUrl, { log: sink.log, nowMs: 1_700_000_000_000 });
      expect(sink.rows.map((row) => (row.metadata as Record<string, unknown>).code)).toEqual(["unreachable"]);
    });

    it("keeps the 15-minute window bound while the two arms stay separate", async () => {
      const baseUrl = "http://127.0.0.1:3481";
      const captured = installFakeHttpRequest();
      const slow = backend(baseUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[0]!.req.emit("timeout");
      await slow;

      const first = captureSink();
      reportStashReadOutcome(first.host as never, baseUrl, { log: first.log, nowMs: 1_700_000_000_000 });
      expect(first.rows).toHaveLength(1);

      // Same (server, code) inside the refresh floor: the bound holds, so a standing refusal stays
      // countable rather than one row per turn. The marker advances even when the sink is hostile.
      const second = captureSink();
      reportStashReadOutcome(second.host as never, baseUrl, { log: second.log, nowMs: 1_700_000_000_000 + 60_000 });
      expect(second.rows).toHaveLength(0);

      // Past the floor the same arm may age again, which is how an operator sees a stall age.
      const third = captureSink();
      reportStashReadOutcome(third.host as never, baseUrl, {
        log: third.log,
        nowMs: 1_700_000_000_000 + STASH_READ_REFUSAL_AUDIT_REFRESH_FLOOR_MS + 1,
      });
      expect(third.rows).toHaveLength(1);
    });

    it("writes no row for the two honest answers, so the event counts refusals only", async () => {
      const baseUrl = "http://127.0.0.1:3480";
      const captured = installFakeHttpRequest();
      const answered = backend(baseUrl).search("/proj", { query: "alpha" });
      await answer(captured, 0, 200, JSON.stringify({ results: [] }));
      await answered;
      // `no-match` is in the closed outcome set but deliberately NOT row-worthy: auditing the honest
      // empty answer would bury the refusals under the traffic an operator is trying to count. That
      // is the whole difference between the outcome set and the row-worthy set, witnessed here rather
      // than by exporting the second set.
      const sink = captureSink();
      reportStashReadOutcome(sink.host as never, baseUrl, { log: sink.log, nowMs: 1_700_000_000_000 });
      expect(sink.rows).toHaveLength(0);
      expect(sink.warnLines).toHaveLength(0);
    });

    it("keeps the vocabulary declared in both closed sets and leaves the scope set alone", () => {
      expect(STASH_READ_OUTCOME_CODES).toContain("timeout");
      expect(STASH_READ_OUTCOME_CODES).toContain("no-connection");
      // Retention is deliberate: 7+ days of rows must stay readable, and the residual needs a name
      // that claims nothing. Removing either half of this assertion is the mistake the card fixes.
      expect(STASH_READ_OUTCOME_CODES).toContain("unreachable");
      // A different closed set, on a different axis: this card must not have touched it.
      expect(STASH_READ_SCOPE_OUTCOMES).toEqual(["all-own", "dropped-foreign", "dropped-unidentified"]);
      // The endpoint axis is a different closed set too, unchanged by a code-axis split.
      expect(STASH_READ_ENDPOINTS).toEqual(["keyword-search", "semantic-search", "recent-events", "read", "exists"]);
    });
  });

  describe("hygiene: nothing nameable reaches the record", () => {
    it("carries no key, bearer header, URL, error code, transport sentence, or body in row or warn", async () => {
      const baseUrl = await closedLoopbackBaseUrl();
      await backend(baseUrl).search("/proj", { query: "alpha" });

      const captured = installFakeHttpRequest();
      const unparseableUrl = "http://127.0.0.1:3484";
      const unparseable = backend(unparseableUrl).search("/proj", { query: "alpha" });
      await answer(captured, 0, 200, `<html>${BODY_MARKER}</html>`);
      await unparseable;

      const timeoutUrl = "http://127.0.0.1:3483";
      const bound = backend(timeoutUrl).search("/proj", { query: "alpha" });
      await tick();
      captured[1]!.req.emit("timeout");
      await bound;

      const sink = captureSink();
      reportStashReadOutcome(sink.host as never, baseUrl, { log: sink.log, nowMs: 1_700_000_000_000 });
      reportStashReadOutcome(sink.host as never, unparseableUrl, { log: sink.log, nowMs: 1_700_000_000_000 });
      reportStashReadOutcome(sink.host as never, timeoutUrl, { log: sink.log, nowMs: 1_700_000_000_000 });
      const serialized = JSON.stringify(sink.rows) + "\n" + sink.warnLines.join("\n");
      expect(new Set(sink.rows.map((row) => (row.metadata as Record<string, unknown>).code)))
        .toEqual(new Set(["no-connection", "malformed", "timeout"]));
      expect(serialized).not.toContain(RESOLVED_SECRET);
      expect(serialized).not.toContain("Bearer");
      expect(serialized).not.toContain(baseUrl);
      expect(serialized).not.toContain(unparseableUrl);
      expect(serialized).not.toContain(timeoutUrl);
      expect(serialized).not.toContain("ECONNREFUSED");
      expect(serialized).not.toContain("ETIMEDOUT");
      expect(serialized).not.toContain("Stash request timed out");
      expect(serialized).not.toContain(BODY_MARKER);
      expect(serialized).not.toContain(TRANSPORT_SENTENCE);
      // What it DOES carry: the fixed code, the fixed endpoint id, a boolean, a count.
      for (const row of sink.rows) {
        expect(Object.keys(row.metadata as Record<string, unknown>).sort())
          .toEqual(["code", "endpoint", "keyResolved", "resultCount"]);
      }
      expect(sink.warnLines.length).toBeGreaterThan(0);
      for (const line of sink.warnLines) {
        expect(line).toMatch(/code=\S+ endpoint=\S+ keyResolved=(true|false)/);
      }
    });
  });
});

// `StashReadEndpoint` is imported for the endpoint-axis assertion above; reference it so the type
// import cannot be pruned as unused by a future lint pass.
export type __Rufu1160EndpointTypeWitness = StashReadEndpoint;
