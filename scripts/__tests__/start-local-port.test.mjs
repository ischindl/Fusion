import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import {
  PortRefusalError,
  formatPortRefusal,
  parseLsofHolder,
  parseSsHolder,
  planPortSelection,
  resolveListeningHolder,
  selectStartupPort,
} from "../lib/start-local-port.mjs";

const HOST = "127.0.0.1";

/** Fake socket table: only `ss -ltnp` and the `lsof` form are read, so those two shapes are enough. */
function ssTable(port, pid, command = "node") {
  return [
    "State Recv-Q Send-Q Local Address:Port Peer Address:Port Process",
    `LISTEN 0 511 127.0.0.1:${port} 0.0.0.0:* users:(("${command}",pid=${pid},fd=22))`,
  ].join("\n");
}

test("a port named on the command line is honoured exactly", async () => {
  const canListen = async () => {
    throw new Error("the strict path must ask once");
  };
  const asked = [];
  const result = await selectStartupPort({
    requestedPort: 4050,
    explicit: true,
    host: HOST,
    canListen: async (port) => {
      asked.push(port);
      return true;
    },
    holderFor: async () => {
      throw new Error("no holder read is needed when the port is free");
    },
  });
  assert.equal(result.port, 4050);
  assert.equal(result.scanned, false);
  assert.deepEqual(asked, [4050]);
  assert.equal(typeof canListen, "function");
});

test("an occupied explicit port refuses instead of drifting to the next free number", async () => {
  const asked = [];
  let refused;
  try {
    await selectStartupPort({
      requestedPort: 4050,
      explicit: true,
      host: HOST,
      canListen: async (port) => {
        asked.push(port);
        return false;
      },
      holderFor: async () => ({ pid: 4242, command: "node", address: `127.0.0.1:4050` }),
    });
  } catch (error) {
    refused = error;
  }
  assert.ok(refused instanceof PortRefusalError, "expected a refusal, not a silent rebind");
  // The old behaviour: one warning and a different port. That is what made the incident unreadable.
  assert.deepEqual(asked, [4050], "a refused launch must not scan for a replacement port");
  assert.match(refused.message, /pid 4242 \(node\) at 127\.0\.0\.1:4050/);
  assert.match(refused.message, /refuses to start on a different port/);
  assert.match(refused.message, /--port/);
});

test("the untyped default keeps walking to the first free port", async () => {
  const asked = [];
  const result = await selectStartupPort({
    requestedPort: 4050,
    explicit: false,
    host: HOST,
    canListen: async (port) => {
      asked.push(port);
      return port >= 4052;
    },
  });
  assert.equal(result.port, 4052);
  assert.equal(result.scanned, true);
  assert.deepEqual(asked, [4050, 4051, 4052]);
});

test("a typed 4040 without --allow-4040 shifts to the default range and says why", () => {
  const plan = planPortSelection({ requestedPort: 4040, explicit: true, allowReserved: false });
  assert.equal(plan.mode, "scan");
  assert.equal(plan.startPort, 4050);
  assert.match(plan.note, /reserved for the live dashboard/);

  // With the explicit opt-in, 4040 becomes a promised port like any other typed number.
  assert.deepEqual(planPortSelection({ requestedPort: 4040, explicit: true, allowReserved: true }), {
    mode: "strict",
    port: 4040,
  });
});

test("the scan skips reserved 4040 unless it is allowed", async () => {
  const asked = [];
  await selectStartupPort({
    requestedPort: 4039,
    explicit: false,
    host: HOST,
    allowReserved: false,
    canListen: async (port) => {
      asked.push(port);
      return port > 4040;
    },
  });
  assert.ok(!asked.includes(4040), "reserved port must never be probed without --allow-4040");

  const allowed = [];
  await selectStartupPort({
    requestedPort: 4040,
    explicit: false,
    host: HOST,
    allowReserved: true,
    canListen: async (port) => {
      allowed.push(port);
      return true;
    },
  });
  assert.deepEqual(allowed, [4040]);
});

test("the holder comes from the socket table and is parsed per platform", async () => {
  const holder = await resolveListeningHolder(
    { port: 4050, host: HOST },
    { platform: "linux", execCommand: async () => ssTable(4050, 4242) },
  );
  assert.deepEqual(holder, { pid: 4242, command: "node", address: "127.0.0.1:4050", host: HOST });

  const lsofHolder = await resolveListeningHolder(
    { port: 4050, host: HOST },
    {
      platform: "darwin",
      execCommand: async () =>
        "COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME\nnode 4242 dev 22u IPv4 0xffff 0t0 TCP 127.0.0.1:4050 (LISTEN)",
    },
  );
  assert.equal(lsofHolder.pid, 4242);
  assert.equal(lsofHolder.command, "node");
});

test("the holder read is observation only — no signal, no kill, no fuser", async () => {
  const seen = [];
  await resolveListeningHolder(
    { port: 4050, host: HOST },
    {
      platform: "linux",
      execCommand: async (command, args) => {
        seen.push([command, ...args].join(" "));
        return "";
      },
    },
  );
  assert.deepEqual(seen, ["ss -ltnp"]);
  assert.ok(!seen.some((line) => /\b(kill|pkill|fuser|sig)/i.test(line)), "the guard names holders, it never removes them");
});

test("a host with no socket tools still gets the refusal, with an honest unknown holder", async () => {
  const holder = await resolveListeningHolder(
    { port: 4050, host: HOST },
    { platform: "linux", execCommand: async () => { throw new Error("ss: command not found"); } },
  );
  assert.equal(holder, null);
  const message = formatPortRefusal({ port: 4050, host: HOST, holder: null });
  assert.match(message, /holder unknown/);
  assert.match(message, /already in use/);
});

test("parsers ignore rows for other ports and refuse to guess an ownerless socket", () => {
  assert.equal(parseSsHolder(ssTable(4051, 99), 4050), null);
  // A socket owned by another user: the address is knowable, the owner is not, and the message says so
  // rather than printing a pid nobody can act on.
  assert.deepEqual(parseSsHolder("LISTEN 0 511 127.0.0.1:4050 0.0.0.0:*", 4050), {
    pid: null,
    address: "127.0.0.1:4050",
  });
  assert.match(
    formatPortRefusal({ port: 4050, host: HOST, holder: { pid: null, address: "127.0.0.1:4050" } }),
    /held by a process this user cannot identify at 127\.0\.0\.1:4050/,
  );
  assert.equal(parseLsofHolder("COMMAND PID\nnode 1 2 3 4 5 6 7 127.0.0.1:9999 (LISTEN)", 4050), null);
});

test("`pnpm local --help` states the promise the launcher now keeps", async () => {
  const help = await new Promise((resolveHelp, rejectHelp) => {
    execFile(process.execPath, ["scripts/start-local.mjs", "--help"], { timeout: 20_000 }, (error, stdout) => {
      if (error) rejectHelp(error);
      else resolveHelp(stdout);
    });
  });
  assert.match(help, /used exactly or the\s*\n?\s*launcher refuses/);
});
