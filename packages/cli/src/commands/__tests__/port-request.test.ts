/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
Pins the whole port-intent matrix in one place. Every arm of the promise — including the arms that must
NOT refuse — is asserted here so a later surface cannot re-decide the verdict locally.
*/
import { describe, expect, it, vi } from "vitest";
import {
  assertExplicitPortFree,
  assertInspectorPortHealthy,
  ExplicitPortInUseError,
  InspectorPortUnavailableError,
  isExplicitFixedPort,
  parseInspectorFlags,
  parsePortIntent,
  resolvePortBindingPolicy,
  type PortIntent,
} from "../port-request.js";

const EXPLICIT_FLAG = { flagPresent: true, flagValue: "4123" };

describe("parsePortIntent — precedence flag > env > prompt > default", () => {
  it("takes the flag over every other source", () => {
    const intent = parsePortIntent({
      ...EXPLICIT_FLAG,
      envValue: "9999",
      promptValue: 8080,
      defaultValue: 4040,
      host: "0.0.0.0",
    });
    expect(intent).toEqual({ requested: 4123, source: "flag", fallbackAllowed: false, probeDeferred: false, host: "0.0.0.0" });
  });

  it("takes the PORT env over a prompt choice and the default", () => {
    const intent = parsePortIntent({ envValue: "9090", promptValue: 8080, defaultValue: 4040 });
    expect(intent.requested).toBe(9090);
    expect(intent.source).toBe("env");
    expect(intent.fallbackAllowed).toBe(false);
  });

  it("takes a prompt choice when no flag and no env named a port", () => {
    const intent = parsePortIntent({ promptValue: 5555, defaultValue: 4040 });
    expect(intent.requested).toBe(5555);
    expect(intent.source).toBe("prompt");
    expect(intent.fallbackAllowed).toBe(false);
  });

  it("labels the unspecified default as a default and keeps its fallback legal (D1)", () => {
    const intent = parsePortIntent({ defaultValue: 4040 });
    expect(intent.source).toBe("default");
    expect(intent.fallbackAllowed).toBe(true);
    expect(isExplicitFixedPort(intent)).toBe(false);
  });

  it("treats a present but unparsable flag value as no request rather than a bogus promise", () => {
    const intent = parsePortIntent({ flagPresent: true, flagValue: "abc", defaultValue: 4040 });
    expect(intent.source).toBe("default");
    expect(intent.requested).toBe(4040);
  });

  it("rejects out-of-range numbers instead of promising port 70000", () => {
    for (const bad of ["70000", "-1", "1.5", ""]) {
      expect(parsePortIntent({ flagPresent: true, flagValue: bad, defaultValue: 4040 }).source).toBe("default");
    }
  });

  it("marks a flag absent as unspecified even when the value is sitting there", () => {
    // bin.ts reads args[idx + 1]; a trailing --port with no value must not become a promise.
    expect(parsePortIntent({ flagPresent: false, flagValue: undefined, defaultValue: 4040 }).source).toBe("default");
  });

  it("records a restart-respawn child as deferred (D6)", () => {
    const intent = parsePortIntent({ ...EXPLICIT_FLAG, isRespawnChild: true });
    expect(intent.probeDeferred).toBe(true);
    expect(resolvePortBindingPolicy(intent)).toBe("defer-to-restart-ladder");
  });

  it("defaults the host to loopback so a refusal always names an interface", () => {
    expect(parsePortIntent({}).host).toBe("127.0.0.1");
  });
});

describe("resolvePortBindingPolicy", () => {
  it("refuses an explicitly named fixed port", () => {
    const intent = parsePortIntent(EXPLICIT_FLAG);
    expect(isExplicitFixedPort(intent)).toBe(true);
    expect(resolvePortBindingPolicy(intent)).toBe("refuse");
  });

  it("honours --port 0 as the deliberate ephemeral opt-in", () => {
    const intent = parsePortIntent({ flagPresent: true, flagValue: "0" });
    expect(isExplicitFixedPort(intent)).toBe(false);
    expect(resolvePortBindingPolicy(intent)).toBe("rebind");
  });

  it("keeps the RUFU-513 rebind for the unnamed default (D1)", () => {
    expect(resolvePortBindingPolicy(parsePortIntent({ defaultValue: 4040 }))).toBe("rebind");
  });

  it("lets deferral win over a refusal so restart keeps its ladder (D6)", () => {
    const intent: PortIntent = {
      requested: 4123,
      source: "flag",
      fallbackAllowed: false,
      probeDeferred: true,
      host: "127.0.0.1",
    };
    expect(resolvePortBindingPolicy(intent)).toBe("defer-to-restart-ladder");
  });

  it("keeps the daemon's ephemeral default off the refusal path", () => {
    expect(resolvePortBindingPolicy(parsePortIntent({ defaultValue: 0 }))).toBe("rebind");
  });
});

describe("assertExplicitPortFree", () => {
  it("throws naming the holder and the requested port when the bind is refused", async () => {
    const error = await assertExplicitPortFree(parsePortIntent(EXPLICIT_FLAG), {
      probeBind: async () => false,
      holderDeps: {
        platform: "linux",
        execCommand: async () => 'LISTEN 0 511 127.0.0.1:4123 0.0.0.0:* users:(("node",pid=4242,fd=22))\n',
      },
    }).then(() => null).catch((err: unknown) => err);

    expect(error).toBeInstanceOf(ExplicitPortInUseError);
    const thrown = error as ExplicitPortInUseError;
    expect(thrown.requestedPort).toBe(4123);
    expect(thrown.source).toBe("flag");
    expect(thrown.holder?.pid).toBe(4242);
    expect(thrown.holder?.command).toBe("node");
    expect(thrown.message).toContain("pid 4242");
    expect(thrown.message).toContain("--port 0");
  });

  it("does nothing when the port binds", async () => {
    const probe = vi.fn(async () => true);
    await expect(assertExplicitPortFree(parsePortIntent(EXPLICIT_FLAG), { probeBind: probe })).resolves.toBeUndefined();
    expect(probe).toHaveBeenCalledWith(4123, "127.0.0.1");
  });

  it("never probes for a policy that is not a refusal", async () => {
    const probe = vi.fn(async () => false);
    await assertExplicitPortFree(parsePortIntent({ flagPresent: true, flagValue: "0" }), { probeBind: probe });
    await assertExplicitPortFree(parsePortIntent({ defaultValue: 4040 }), { probeBind: probe });
    await assertExplicitPortFree(parsePortIntent({ ...EXPLICIT_FLAG, isRespawnChild: true }), { probeBind: probe });
    expect(probe).not.toHaveBeenCalled();
  });

  it("still refuses with an honest holder-unknown sentence when the OS cannot name one", async () => {
    const thrown = await assertExplicitPortFree(parsePortIntent(EXPLICIT_FLAG), {
      probeBind: async () => false,
      holderDeps: {
        platform: "linux",
        execCommand: async () => { throw new Error("spawn ss ENOENT"); },
      },
    }).then(() => null).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(ExplicitPortInUseError);
    expect((thrown as ExplicitPortInUseError).holder).toBeNull();
    expect((thrown as ExplicitPortInUseError).message).toContain("holder unknown");
  });
});

describe("parseInspectorFlags", () => {
  it("reads the bare flag and reports the default address", () => {
    expect(parseInspectorFlags(["--inspect"], undefined)).toEqual({
      requested: true,
      host: "127.0.0.1",
      port: 9229,
    });
  });

  it("reads host:port out of --inspect-brk and NODE_OPTIONS alike", () => {
    expect(parseInspectorFlags(["--inspect-brk=0.0.0.0:9230"], undefined).port).toBe(9230);
    expect(parseInspectorFlags(["--inspect-brk=0.0.0.0:9230"], undefined).host).toBe("0.0.0.0");
    expect(parseInspectorFlags([], "--inspect=9231").port).toBe(9231);
    expect(parseInspectorFlags(["--inspect-port=9232"], undefined)).toEqual({
      requested: true,
      host: "127.0.0.1",
      port: 9232,
    });
  });

  it("reports not-requested for an ordinary launch", () => {
    expect(parseInspectorFlags(["--max-old-space-size=4096"], undefined).requested).toBe(false);
  });
});

describe("assertInspectorPortHealthy", () => {
  it("refuses a requested inspector that never bound", async () => {
    const thrown = await assertInspectorPortHealthy({
      parseFlags: () => ({ requested: true, host: "127.0.0.1", port: 9229 }),
      currentUrl: () => null,
      holderDeps: {
        platform: "linux",
        execCommand: async () => 'LISTEN 0 511 127.0.0.1:9229 0.0.0.0:* users:(("node",pid=77,fd=19))\n',
      },
    }).then(() => null).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(InspectorPortUnavailableError);
    expect((thrown as InspectorPortUnavailableError).requestedPort).toBe(9229);
    expect((thrown as InspectorPortUnavailableError).holder?.pid).toBe(77);
  });

  it("passes when the inspector reports a url", async () => {
    const currentUrl = vi.fn(() => "ws://127.0.0.1:9229/abc");
    await expect(assertInspectorPortHealthy({
      parseFlags: () => ({ requested: true, host: "127.0.0.1", port: 9229 }),
      currentUrl,
    })).resolves.toBeUndefined();
    expect(currentUrl).toHaveBeenCalled();
  });

  it("asks nothing of a process that never requested a debugger", async () => {
    const currentUrl = vi.fn(() => null);
    await expect(assertInspectorPortHealthy({
      parseFlags: () => ({ requested: false, host: "127.0.0.1", port: 9229 }),
      currentUrl,
    })).resolves.toBeUndefined();
    expect(currentUrl).not.toHaveBeenCalled();
  });
});
