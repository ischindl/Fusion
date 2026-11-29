import { describe, it, expect } from "vitest";
import { inspect } from "node:util";
import { redactBearerTokenArgs, redactBearerTokenMaterial } from "../secrets/redact-bearer-token.js";

/*
FNXC:BearerTokenSink 2026-11-23-09:44 (RUFU-687):
The dashboard bearer credential was measured 175 times inside `/tmp/fusion-prod-20261006.log` — a file a
watchdog produced by appending the served dashboard's stdout — and the extracted value authenticated
`POST /api/tasks/:id/bypass-review` with HTTP 200. These cases pin the credential-specific scrub that is
the runtime last line: the credential forms it must catch, and the shapes it must NOT touch. The
counter-examples are as load-bearing as the detections: the neighbouring house tool (`redactSecrets`)
also strips long hex and long base64, which silently erases git SHAs from every log line, so an
over-broad scrub is a defect and not a safer default.
*/

/** A token in the shipped `fn_<32 hex>` format. */
const TOKEN = "fn_0123456789abcdef0123456789abcdef";

describe("redactBearerTokenMaterial — credential forms", () => {
  it("masks the token format appearing bare in a message", () => {
    const out = redactBearerTokenMaterial(`Token:   ${TOKEN}`);
    expect(out).not.toContain(TOKEN);
    expect(out).toBe("Token:   ****cdef");
  });

  it("masks the launch-link form token=<value> and keeps the key", () => {
    const out = redactBearerTokenMaterial(`Open http://127.0.0.1:4040/?token=${TOKEN}`);
    expect(out).not.toContain(TOKEN);
    expect(out).toContain("?token=****cdef");
  });

  it("masks the authentication query channel fn_token=<value> and keeps neighbouring params", () => {
    const out = redactBearerTokenMaterial(`/api/tasks/FN-1/attachments?fn_token=${TOKEN}&projectId=p1`);
    expect(out).not.toContain(TOKEN);
    expect(out).toBe("/api/tasks/FN-1/attachments?fn_token=****cdef&projectId=p1");
  });

  it("masks a bare assignment token=<value> and access_token=<value>", () => {
    expect(redactBearerTokenMaterial("token=abcdefghijklmnopqrst")).toBe("token=****qrst");
    expect(redactBearerTokenMaterial("access_token=abcdefghijklmnopqrst")).toBe("access_token=****qrst");
  });

  it("masks the Authorization header with and without the Bearer scheme, keeping the scheme", () => {
    const withScheme = redactBearerTokenMaterial(`Authorization: Bearer ${TOKEN}`);
    expect(withScheme).not.toContain(TOKEN);
    expect(withScheme).toBe("Authorization: Bearer ****cdef");
    expect(redactBearerTokenMaterial(`authorization:${TOKEN}`)).toBe("authorization:****cdef");
  });

  it("masks the percent-encoded token format", () => {
    const encoded = `?fn_token=${TOKEN.replace("_", "%5F")}`;
    const out = redactBearerTokenMaterial(encoded);
    expect(out).not.toContain("%5F");
    expect(out).toBe("?fn_token=****cdef");
  });

  it("masks a credential embedded in a JSON-serialized record without eating the closing quote", () => {
    const line = JSON.stringify({ path: `/api/x?fn_token=${TOKEN}`, method: "GET", statusCode: 500 });
    const out = redactBearerTokenMaterial(line);
    expect(out).not.toContain(TOKEN);
    // The surrounding structured record stays intact and parseable apart from the masked value.
    expect(() => JSON.parse(out)).not.toThrow();
    expect(JSON.parse(out).path).toBe("/api/x?fn_token=****cdef");
    expect(JSON.parse(out).statusCode).toBe(500);
  });

  it("masks an operator-set token that matches no token format (key form)", () => {
    // `--token` / $FUSION_DASHBOARD_TOKEN accept any string, so the format alone cannot be the detection.
    const out = redactBearerTokenMaterial("fn_token=operatorChosenValueNotHexAtAll");
    expect(out).not.toContain("operatorChosenValueNotHexAtAll");
    expect(out).toBe("fn_token=****tAll");
  });
});

describe("redactBearerTokenMaterial — no over-redaction", () => {
  it.each([
    ["a 40-char git SHA", "commit 0123456789abcdef0123456789abcdef01234567 landed"],
    ["a token count", "tokenCount=1234"],
    ["a prompt-token metric", "prompt tokens=900 completion tokens=210"],
    ["an unrelated 64-char base64", "sig SGVsbG9Xb3JsZEhlbGxvV29ybGRIZWxsb1dvcmxkSGVsbG9Xb3JsZA== sent"],
    ["a task id", "task FN-687 in-review"],
    ["the severity marker", "\u0000fnlvl=error\u0000[scheduler] released hold"],
  ])("leaves %s byte-identical", (_label, text) => {
    expect(redactBearerTokenMaterial(text)).toBe(text);
  });

  it("returns the identical string instance for trigger-free input", () => {
    const text = "scheduler released hold for FN-42";
    expect(redactBearerTokenMaterial(text)).toBe(text);
  });

  it("tolerates an empty string", () => {
    expect(redactBearerTokenMaterial("")).toBe("");
  });
});

describe("redactBearerTokenArgs — the variadic context contract", () => {
  it("scrubs a plain context object and nested containers, keeping keys, order and undefined values", () => {
    const context = {
      method: "GET",
      path: `/api/tasks/FN-1/attachments?fn_token=${TOKEN}`,
      statusCode: 500,
      cause: undefined,
      nested: { deep: { deeper: [`retry with ?token=${TOKEN}`] } },
    };
    const [message, scrubbed] = redactBearerTokenArgs(["Request failed", context]) as [
      string,
      typeof context,
    ];

    expect(message).toBe("Request failed");
    expect(scrubbed.path).toBe("/api/tasks/FN-1/attachments?fn_token=****cdef");
    expect(scrubbed.nested.deep.deeper[0]).toBe("retry with ?token=****cdef");
    expect(inspect([message, scrubbed])).not.toContain(TOKEN);
    expect(Object.keys(scrubbed)).toEqual(["method", "path", "statusCode", "cause", "nested"]);
    expect("cause" in scrubbed).toBe(true);
    expect(scrubbed.cause).toBeUndefined();
    expect(scrubbed.statusCode).toBe(500);
  });

  it("does not mutate the caller's object", () => {
    const context = { path: `/api/x?fn_token=${TOKEN}` };
    redactBearerTokenArgs([context]);
    expect(context.path).toContain(TOKEN);
  });

  it("scrubs a top-level array argument and its nested entries", () => {
    const [scrubbed] = redactBearerTokenArgs([[`a?token=${TOKEN}`, [`b?fn_token=${TOKEN}`, "clean entry"]]]) as [
      [string, [string, string]],
    ];
    expect(scrubbed[0]).toBe("a?token=****cdef");
    expect(scrubbed[1][0]).toBe("b?fn_token=****cdef");
    expect(scrubbed[1][1]).toBe("clean entry");
  });

  it("terminates on a cyclic context and leaves no unscrubbed alias reachable", () => {
    const context: Record<string, unknown> = { path: `/p?fn_token=${TOKEN}` };
    context.self = context;
    context.other = { back: context };
    const [scrubbed] = redactBearerTokenArgs([context]) as [Record<string, unknown>];

    expect(scrubbed).not.toBe(context);
    expect(scrubbed.path).toBe("/p?fn_token=****cdef");
    // The cycle resolves to the scrubbed copy, so no branch can still print the original value.
    expect(scrubbed.self).toBe(scrubbed);
    expect((scrubbed.other as { back: unknown }).back).toBe(scrubbed);
    expect(inspect(scrubbed)).not.toContain(TOKEN);
  });

  it("returns an Error by reference rather than cloning it", () => {
    const err = new Error(`boom ?token=${TOKEN}`);
    expect(redactBearerTokenArgs([err])[0]).toBe(err);
  });

  it("passes an unrelated class instance through unchanged", () => {
    class Payload {
      constructor(readonly url: string) {}
    }
    const payload = new Payload(`u?fn_token=${TOKEN}`);
    expect(redactBearerTokenArgs([payload])[0]).toBe(payload);
  });

  it("masks a string held under a credential-named key even when it matches no token format", () => {
    // An operator-set token (`--token`, $FUSION_DASHBOARD_TOKEN) is exactly this shape.
    const [scrubbed] = redactBearerTokenArgs([
      { token: "operatorChosenSecret", authorization: "opaqueHeaderValue", tokenCount: 7 },
    ]) as [Record<string, unknown>];
    expect(scrubbed.token).toBe("****cret");
    expect(scrubbed.authorization).toBe("****alue");
    // A number under a token-shaped key is not a credential and keeps its value.
    expect(scrubbed.tokenCount).toBe(7);
  });

  it("returns the identical array instance when no argument can carry a trigger", () => {
    const args = ["plain message", { path: "/api/tasks", statusCode: 200 }, 42];
    expect(redactBearerTokenArgs(args)).toBe(args);
  });

  it("returns the identical empty array instance", () => {
    const args: unknown[] = [];
    expect(redactBearerTokenArgs(args)).toBe(args);
  });
});
