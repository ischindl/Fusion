import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { inspect } from "node:util";
import { setLogLevelMarkerCapture } from "@fusion/core/log-severity-markers";
import { createLogger, schedulerLog, executorLog } from "../logger.js";

/*
FNXC:BearerTokenSink 2026-11-23-09:44 (RUFU-687):
Mirror of the core logger's credential boundary for the engine lanes. The measured defect was a
production log file holding 175 copies of the dashboard bearer credential (`/tmp/fusion-prod-20261006.log`),
one of which replayed successfully against `POST /api/tasks/:id/bypass-review`. Engine lanes are the
highest-volume log producers in the repository, so the same last line applies to their pre-built loggers
(`schedulerLog`, `executorLog`, …) and not only to the factory.

Assertions read the serialized ARGUMENT because the engine's structured calls put the interesting record
there — `log.error(sentence, { path, stack, cause })` — and `?fn_token=` is an official authentication
channel, so a route reaching that record carries a working credential with it. The no-over-redaction
counter-examples are pinned beside the detections on purpose: a scrub that erased git SHAs or
`prompt tokens=` metrics would trade a credential leak for a blind engine.
*/

const TOKEN = "fn_0123456789abcdef0123456789abcdef";

describe("engine createLogger bearer-token boundary", () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let errorSpy: ReturnType<typeof vi.spyOn>;
  const originalDebug = process.env.FUSION_DEBUG;
  const originalMarkers = process.env.FUSION_LOG_SEVERITY_MARKERS;

  beforeEach(() => {
    delete process.env.FUSION_DEBUG;
    delete process.env.FUSION_LOG_SEVERITY_MARKERS;
    setLogLevelMarkerCapture(false);
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    if (originalDebug === undefined) delete process.env.FUSION_DEBUG;
    else process.env.FUSION_DEBUG = originalDebug;
    if (originalMarkers === undefined) delete process.env.FUSION_LOG_SEVERITY_MARKERS;
    else process.env.FUSION_LOG_SEVERITY_MARKERS = originalMarkers;
    setLogLevelMarkerCapture(false);
    warnSpy.mockRestore();
    errorSpy.mockRestore();
  });

  /** Everything the spy received, rendered the way a stream would receive it. */
  function rendered(spy: ReturnType<typeof vi.spyOn>): string {
    return spy.mock.calls.map((call) => call.map((entry) => inspect(entry)).join(" ")).join("\n");
  }

  it.each([
    ["log", (l: ReturnType<typeof createLogger>, m: string, ...a: unknown[]) => l.log(m, ...a)],
    ["warn", (l: ReturnType<typeof createLogger>, m: string, ...a: unknown[]) => l.warn(m, ...a)],
    ["error", (l: ReturnType<typeof createLogger>, m: string, ...a: unknown[]) => l.error(m, ...a)],
  ])("scrubs the token format out of the message on %s()", (_name, emit) => {
    const logger = createLogger("engine-bearer");
    emit(logger, `dashboard token is ${TOKEN}`);

    expect(rendered(errorSpy) + rendered(warnSpy)).not.toContain(TOKEN);
  });

  it("keeps debug() output scrubbed when FUSION_DEBUG opts the subsystem in", () => {
    process.env.FUSION_DEBUG = "engine-bearer";
    createLogger("engine-bearer").debug(`launch with ${TOKEN}`);

    expect(errorSpy).toHaveBeenCalled();
    expect(rendered(errorSpy)).not.toContain(TOKEN);
  });

  it("scrubs the credential out of the variadic CONTEXT argument, not just the message", () => {
    schedulerLog.error("Request failed", {
      method: "GET",
      path: `/api/tasks/FN-1/attachments?fn_token=${TOKEN}`,
      statusCode: 500,
    });

    const sink = rendered(errorSpy);
    expect(sink).not.toContain(TOKEN);
    expect(sink).toContain("/api/tasks/FN-1/attachments");
    expect(sink).toContain("statusCode: 500");
  });

  it("scrubs a credential carried through a pre-built subsystem logger", () => {
    executorLog.warn("retrying", { request: { headers: [`Authorization: Bearer ${TOKEN}`] } });

    const sink = rendered(warnSpy);
    expect(sink).not.toContain(TOKEN);
    expect(sink).toContain("Authorization: Bearer ****cdef");
  });

  it("keeps the severity marker and the [prefix] tag intact while scrubbing", () => {
    process.env.FUSION_LOG_SEVERITY_MARKERS = "1";
    executorLog.error(`failed with ${TOKEN}`);

    const payload = String(errorSpy.mock.calls[0]?.[0]);
    expect(payload.startsWith("\u0000fnlvl=error\u0000[executor] ")).toBe(true);
    expect(payload).not.toContain(TOKEN);
  });

  it("leaves the diagnostic payload untouched when no credential is present", () => {
    const context = {
      commit: "0123456789abcdef0123456789abcdef01234567",
      tokenCount: 1234,
      usage: "prompt tokens=900 completion tokens=210",
      signature: "SGVsbG9Xb3JsZEhlbGxvV29ybGRIZWxsb1dvcmxkSGVsbG9Xb3JsZA==",
    };
    schedulerLog.error("metrics", context);

    const sink = rendered(errorSpy);
    for (const [key, value] of Object.entries(context)) {
      expect(sink, key).toContain(String(value));
    }
  });

  it("never throws from the scrub, whatever the argument shape", () => {
    const cyclic: Record<string, unknown> = { path: `/x?fn_token=${TOKEN}` };
    cyclic.self = cyclic;

    expect(() => schedulerLog.error("cyclic", cyclic, undefined, null, 0, new Error("boom"))).not.toThrow();
    expect(rendered(errorSpy)).not.toContain(TOKEN);
  });
});
