/*
FNXC:PortPromise 2026-11-24-11:13 (RUFU-1166):
The holder parsers are pure over captured tool output, so this file pins them against fixtures rather
than binaries. Nothing here may bind, probe, or name the reserved operator port 4040 — every fixture
uses an ephemeral-range port, which is also what the port-guard smoke is allowed to touch.
*/
import { describe, expect, it, vi } from "vitest";
import {
  formatPortConflictMessage,
  parseLsofOutput,
  parseNetstatOutput,
  parseSsOutput,
  parseTasklistOutput,
  resolvePortHolder,
} from "../port-holder.js";

const PORT = 4321;

const SS_BUSY = [
  "State  Recv-Q Send-Q Local Address:Port Peer Address:PortProcess",
  "LISTEN 0      128    127.0.0.1:5432    0.0.0.0:*    users:((\"postgres\",pid=991,fd=5))",
  `LISTEN 0      511    127.0.0.1:${PORT}    0.0.0.0:*    users:((\"node\",pid=4242,fd=22))`,
].join("\n");

const LSOF_BUSY = [
  "COMMAND  PID      USER   FD   TYPE             DEVICE SIZE/OFF NODE NAME",
  `node    4321 operator   22u  IPv4 0x1234567890      0t0  TCP 127.0.0.1:${PORT} (LISTEN)`,
].join("\n");

const NETSTAT_BUSY = [
  "Active Connections",
  "  Proto  Local Address          Foreign Address        State           PID",
  "  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1148",
  `  TCP    0.0.0.0:${PORT}         0.0.0.0:0              LISTENING       11480`,
  "  TCP    127.0.0.1:5432         0.0.0.0:0              ESTABLISHED     991",
].join("\n");

describe("parseSsOutput", () => {
  it("names the pid and command that own the requested port", () => {
    expect(parseSsOutput(SS_BUSY, PORT)).toEqual({ pid: 4242, command: "node", address: `127.0.0.1:${PORT}` });
  });

  it("returns null when no row listens on that port", () => {
    expect(parseSsOutput(SS_BUSY, 4999)).toBeNull();
  });

  it("returns null for a row owned by another user, which carries no pid= at all", () => {
    const foreign = `LISTEN 0 511 127.0.0.1:${PORT} 0.0.0.0:*`;
    expect(parseSsOutput(foreign, PORT)).toBeNull();
  });

  it("does not mistake a peer address or a neighbouring port for a match", () => {
    // 4321 must not be found inside 43210, and the peer column is not the local socket.
    expect(parseSsOutput(`LISTEN 0 511 127.0.0.1:43210 0.0.0.0:* users:(("x",pid=1,fd=2))`, PORT)).toBeNull();
  });

  it("does not confuse `pid=` with a sibling key such as `tpid=`", () => {
    expect(parseSsOutput(`LISTEN 0 511 127.0.0.1:${PORT} 0.0.0.0:* tpid=(("nope",pid=7,fd=1))`, PORT)?.pid).toBe(7);
  });

  it("survives an empty table", () => {
    expect(parseSsOutput("", PORT)).toBeNull();
  });
});

describe("parseLsofOutput", () => {
  it("names the pid and command from the listener row", () => {
    expect(parseLsofOutput(LSOF_BUSY, PORT)).toEqual({ pid: 4321, command: "node", address: `127.0.0.1:${PORT}` });
  });

  it("ignores the header row and unrelated ports", () => {
    expect(parseLsofOutput(LSOF_BUSY, 4999)).toBeNull();
    expect(parseLsofOutput("COMMAND  PID  USER   FD   TYPE DEVICE SIZE/OFF NODE NAME", PORT)).toBeNull();
  });
});

describe("parseNetstatOutput", () => {
  it("names the pid from the LISTENING row only", () => {
    expect(parseNetstatOutput(NETSTAT_BUSY, PORT)).toEqual({ pid: 11480, address: `0.0.0.0:${PORT}` });
  });

  it("refuses to accuse an ESTABLISHED connection to the port", () => {
    expect(parseNetstatOutput(NETSTAT_BUSY, 5432)).toBeNull();
  });
});

describe("parseTasklistOutput", () => {
  it("reads the image name for the pid", () => {
    expect(parseTasklistOutput('"node.exe","11480","Console","1","123 K"', 11480)).toBe("node.exe");
  });

  it("returns undefined when the pid is not in the output", () => {
    expect(parseTasklistOutput("INFO: No tasks are running which match the specified criteria.", 11480)).toBeUndefined();
  });
});

describe("resolvePortHolder", () => {
  it("queries ss on linux and lsof on macOS, through the injected runner only", async () => {
    const execCommand = vi.fn(async () => SS_BUSY);
    await expect(resolvePortHolder({ port: PORT }, { platform: "linux", execCommand }))
      .resolves.toEqual({ pid: 4242, command: "node", address: `127.0.0.1:${PORT}` });
    expect(execCommand).toHaveBeenCalledWith("ss", ["-ltnp"], expect.any(Number));

    execCommand.mockResolvedValue(LSOF_BUSY);
    await resolvePortHolder({ port: PORT }, { platform: "darwin", execCommand });
    expect(execCommand).toHaveBeenCalledWith("lsof", ["-nP", `-iTCP:${PORT}`, "-sTCP:LISTEN"], expect.any(Number));
  });

  it("pairs netstat with tasklist on Windows", async () => {
    const execCommand = vi.fn(async (command: string) => (command === "netstat" ? NETSTAT_BUSY : '"node.exe","11480","Console","1","1 K"'));
    await expect(resolvePortHolder({ port: PORT }, { platform: "win32", execCommand }))
      .resolves.toEqual({ pid: 11480, command: "node.exe", address: `0.0.0.0:${PORT}` });
  });

  it("answers null, never throwing, when the binary is missing (a container without ss/lsof)", async () => {
    const execCommand = vi.fn(async () => { throw Object.assign(new Error("spawn ss ENOENT"), { code: "ENOENT" }); });
    await expect(resolvePortHolder({ port: PORT }, { platform: "linux", execCommand })).resolves.toBeNull();
  });

  it("answers null when the tool run exceeds its bound", async () => {
    const execCommand = vi.fn((_c: string, _a: string[], timeoutMs: number) => new Promise<string>((_resolve, reject) => {
      setTimeout(() => reject(Object.assign(new Error("timed out"), { killed: true })), Math.min(timeoutMs, 5));
    }));
    await expect(resolvePortHolder({ port: PORT }, { platform: "linux", execCommand, timeoutMs: 20 })).resolves.toBeNull();
  });

  it("answers null for a port that was never a request", async () => {
    const execCommand = vi.fn(async () => SS_BUSY);
    await expect(resolvePortHolder({ port: 0 }, { platform: "linux", execCommand })).resolves.toBeNull();
    expect(execCommand).not.toHaveBeenCalled();
  });

  it("never runs a signal or a kill: the only commands it may invoke are the three read-only tools", async () => {
    const calls: string[] = [];
    const execCommand = vi.fn(async (command: string) => { calls.push(command); return SS_BUSY; });
    await resolvePortHolder({ port: PORT }, { platform: "linux", execCommand });
    expect(calls).toEqual(["ss"]);
  });
});

describe("formatPortConflictMessage", () => {
  it("names port, interface, holder and all three remedies", () => {
    const message = formatPortConflictMessage({
      port: PORT,
      host: "0.0.0.0",
      source: "flag",
      holder: { pid: 4242, command: "node", address: `0.0.0.0:${PORT}` },
    });
    expect(message).toContain(`Port ${PORT} on 0.0.0.0`);
    expect(message).toContain("pid 4242 (node)");
    expect(message).toContain("Stop the process holding");
    expect(message).toContain("pass another --port");
    expect(message).toContain("--port 0");
  });

  it("says holder unknown rather than inventing one", () => {
    const message = formatPortConflictMessage({ port: PORT, host: "127.0.0.1", source: "env", holder: null });
    expect(message).toContain("holder unknown");
    expect(message).not.toMatch(/pid \d/);
  });
});
