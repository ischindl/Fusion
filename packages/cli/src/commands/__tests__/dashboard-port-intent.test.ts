/*
FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P1):
The port promise lives in one table, but the promise is only kept if the launch surfaces actually feed
that table. Until now the table had unit coverage while the WIRING - argv in, verdict out, for each of
`fn dashboard`, `fn serve`, and `fn daemon` - had none, which is how the original defect survived:
`bin.ts` read a port number and threw away the one bit that said the operator had typed it. These
fixtures call the same exported function the three cases in `bin.ts` call, so a regression in the wiring
(dropping the respawn marker, honouring `PORT` where the command never promised it, treating a typed
`--port 0` as a promise) fails here rather than on an operator's host.
*/
import { describe, it, expect, vi } from "vitest";
import {
  LAUNCH_PORT_DEFAULTS,
  RESTART_RESPAWN_CHILD_ENV,
  isExplicitFixedPort,
  parseLaunchPortIntent,
  rejectInvalidPortFlag,
  resolvePortBindingPolicy,
} from "../port-request.js";

describe("parseLaunchPortIntent — the flag the parser used to lose", () => {
  it("reads a typed --port as a promise on every engine-owning surface", () => {
    for (const command of ["dashboard", "serve", "daemon"] as const) {
      const { intent, rawFlagValue } = parseLaunchPortIntent(command, ["--port", "3000"], {});
      expect(rawFlagValue).toBe("3000");
      expect(intent.requested).toBe(3000);
      expect(intent.source).toBe("flag");
      expect(isExplicitFixedPort(intent)).toBe(true);
      expect(resolvePortBindingPolicy(intent)).toBe("refuse");
    }
  });

  it("honours the -p short form identically", () => {
    const { intent } = parseLaunchPortIntent("serve", ["-p", "3000"], {});
    expect(intent.requested).toBe(3000);
    expect(intent.source).toBe("flag");
    expect(isExplicitFixedPort(intent)).toBe(true);
  });

  /*
  FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P1):
  `--port 0` is the operator asking for an ephemeral port BY NAME. It stays a number they typed, but
  landing somewhere else is exactly what they asked for, so it must not be refused - and it must not be
  the same verdict as an unnamed default either, because the log line and the holder message differ.
  */
  it("treats a typed --port 0 as a deliberate ephemeral request, not a promise", () => {
    const { intent } = parseLaunchPortIntent("dashboard", ["--port", "0"], {});
    expect(intent.requested).toBe(0);
    expect(intent.source).toBe("flag");
    expect(intent.fallbackAllowed).toBe(true);
    expect(isExplicitFixedPort(intent)).toBe(false);
    expect(resolvePortBindingPolicy(intent)).toBe("rebind");
  });

  it("keeps an unnamed default rebinding, which is the behaviour the old silent fall-over relied on", () => {
    expect(LAUNCH_PORT_DEFAULTS).toEqual({ dashboard: 4040, serve: 4040, daemon: 0 });
    const dashboard = parseLaunchPortIntent("dashboard", [], {});
    expect(dashboard.intent.requested).toBe(4040);
    expect(dashboard.intent.source).toBe("default");
    expect(isExplicitFixedPort(dashboard.intent)).toBe(false);
    expect(resolvePortBindingPolicy(dashboard.intent)).toBe("rebind");

    // The daemon has always been ephemeral by default; that default stays legal.
    const daemon = parseLaunchPortIntent("daemon", [], {});
    expect(daemon.intent.requested).toBe(0);
    expect(resolvePortBindingPolicy(daemon.intent)).toBe("rebind");
  });
});

describe("parseLaunchPortIntent — env is a request only where the command promises it", () => {
  it("honours PORT for serve, the surface that documents it", () => {
    const { intent } = parseLaunchPortIntent("serve", [], { PORT: "4041" });
    expect(intent.requested).toBe(4041);
    expect(intent.source).toBe("env");
    expect(isExplicitFixedPort(intent)).toBe(true);
    expect(resolvePortBindingPolicy(intent)).toBe("refuse");
  });

  /*
  FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P1):
  Decision D3: `fn dashboard` never took `PORT` as a listen source, so reading it there would invent a
  promise the command does not make and refuse a launch the operator did not ask to be refused.
  */
  it("does not invent a promise from PORT on the dashboard surface", () => {
    const { intent } = parseLaunchPortIntent("dashboard", [], { PORT: "4041" });
    expect(intent.requested).toBe(4040);
    expect(intent.source).toBe("default");
    expect(isExplicitFixedPort(intent)).toBe(false);
  });

  it("lets a typed flag outrank env, in that order and only that order", () => {
    const { intent } = parseLaunchPortIntent("serve", ["--port", "3000"], { PORT: "4100" });
    expect(intent.requested).toBe(3000);
    expect(intent.source).toBe("flag");
  });
});

describe("parseLaunchPortIntent — the restart-respawn child defers (D6)", () => {
  /*
  FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P1):
  This is the wiring the whole System-panel restart depends on and the single line most likely to be lost
  in a refactor: the child a supervised parent is replacing still holds the port, so a probe that refuses
  there turns every restart into a manual kill. The child's env marker must reach `isRespawnChild`.
  */
  it("defers the collision to the retry ladder for a respawn child, even for a promised port", () => {
    const child = parseLaunchPortIntent("dashboard", ["--port", "3000"], { [RESTART_RESPAWN_CHILD_ENV]: "1" });
    expect(child.intent.probeDeferred).toBe(true);
    expect(isExplicitFixedPort(child.intent)).toBe(true);
    expect(resolvePortBindingPolicy(child.intent)).toBe("defer-to-restart-ladder");
  });

  it("does not defer for any other process, so an ordinary collision still refuses", () => {
    for (const env of [{}, { [RESTART_RESPAWN_CHILD_ENV]: "0" }, { FUSION_RESTART_SUPERVISED: "1" }]) {
      const { intent } = parseLaunchPortIntent("dashboard", ["--port", "3000"], env);
      expect(intent.probeDeferred).toBe(false);
      expect(resolvePortBindingPolicy(intent)).toBe("refuse");
    }
  });
});

describe("parseLaunchPortIntent — the host the refusal has to name", () => {
  it("threads --host into the intent so holder resolution and the message target the same interface", () => {
    const withHost = parseLaunchPortIntent("serve", ["--host", "0.0.0.0", "--port", "3000"], {});
    expect(withHost.host).toBe("0.0.0.0");
    expect(withHost.intent.host).toBe("0.0.0.0");

    const withoutHost = parseLaunchPortIntent("serve", ["--port", "3000"], {});
    expect(withoutHost.host).toBeUndefined();
    expect(withoutHost.intent.host).toBe("127.0.0.1");
  });
});

describe("rejectInvalidPortFlag — a promise the parser cannot represent stops the launch", () => {
  it("refuses a non-numeric --port instead of letting NaN reach app.listen", () => {
    const fail = vi.fn();
    for (const value of ["abc", "70000", "-1", "30.5", ""]) {
      const { intent, rawFlagValue } = parseLaunchPortIntent("dashboard", ["--port", value], {});
      expect(rawFlagValue).toBe(value);
      expect(intent.source).not.toBe("flag");
      rejectInvalidPortFlag("dashboard", rawFlagValue, intent, { fail });
    }
    expect(fail).toHaveBeenCalledTimes(5);
    expect(fail.mock.calls[0]![0]).toContain('"abc"');
    expect(fail.mock.calls[0]![0]).toContain("fn dashboard");
    expect(fail.mock.calls[0]![0]).toContain("honoured exactly");
  });

  it("says nothing when the flag carried a real port or carried no value at all", () => {
    const fail = vi.fn();
    const typed = parseLaunchPortIntent("serve", ["--port", "3000"], {});
    rejectInvalidPortFlag("serve", typed.rawFlagValue, typed.intent, { fail });
    // A dangling flag (`--port` last in argv) has no value to misread; it falls to the default.
    const dangling = parseLaunchPortIntent("serve", ["--port"], {});
    rejectInvalidPortFlag("serve", dangling.rawFlagValue, dangling.intent, { fail });
    expect(fail).not.toHaveBeenCalled();
    expect(dangling.intent.requested).toBe(4040);
  });
});
