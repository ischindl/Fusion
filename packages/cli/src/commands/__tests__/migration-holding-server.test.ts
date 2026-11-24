/*
FNXC:MigrationHoldingPage 2026-07-17-12:50:
The boot-window holding server is the only surface a browser can reach while
the SQLite→PostgreSQL auto-migration blocks dashboard boot. These tests pin its
contract: health JSON (starting → migrating with a progress label), HTML
holding page with 503 for navigations, JSON 503 for other API calls, and a
close() that fully releases the port for the real app.listen().
*/
import { describe, expect, it, vi } from "vitest";
import { startMigrationHoldingServer } from "../migration-holding-server.js";
import { ExplicitPortInUseError } from "../port-request.js";
import type { MigrationProgressEvent } from "@fusion/core";

const HOST = "127.0.0.1";

async function withServer(
  run: (server: NonNullable<Awaited<ReturnType<typeof startMigrationHoldingServer>>>) => Promise<void>,
): Promise<void> {
  const server = await startMigrationHoldingServer({ port: 0, host: HOST });
  expect(server).not.toBeNull();
  try {
    await run(server!);
  } finally {
    await server!.close();
  }
}

describe("startMigrationHoldingServer", () => {
  it("reports starting, then migrating with a progress label on /api/health", async () => {
    await withServer(async (server) => {
      const before = await fetch(`http://${HOST}:${server.port}/api/health`);
      expect(before.status).toBe(200);
      const beforeBody = await before.json();
      expect(beforeBody.status).toBe("starting");
      expect(beforeBody.migration).toEqual({ active: false });

      const event: MigrationProgressEvent = {
        phase: "table-progress",
        sourceSchema: "project",
        table: "tasks",
        tableIndex: 3,
        tableCount: 12,
        processedRows: 500,
        sourceRows: 2000,
      };
      server.setMigrationProgress(event);

      const after = await fetch(`http://${HOST}:${server.port}/api/health`);
      const afterBody = await after.json();
      expect(afterBody.status).toBe("migrating");
      expect(afterBody.holding).toBe(true);
      expect(afterBody.migration.active).toBe(true);
      expect(afterBody.migration.table).toBe("tasks");
      expect(afterBody.migration.processedRows).toBe(500);
      expect(afterBody.migration.sourceRows).toBe(2000);
      expect(typeof afterBody.migration.label).toBe("string");
      expect(afterBody.migration.label).toContain("tasks");
    });
  });

  it("serves a 503 HTML holding page for navigations and 503 JSON for other API calls", async () => {
    await withServer(async (server) => {
      const page = await fetch(`http://${HOST}:${server.port}/`);
      expect(page.status).toBe(503);
      expect(page.headers.get("content-type")).toContain("text/html");
      const html = await page.text();
      expect(html).toContain("migration");
      expect(html).toContain("/api/health");

      const api = await fetch(`http://${HOST}:${server.port}/api/tasks`);
      expect(api.status).toBe(503);
      expect(api.headers.get("content-type")).toContain("application/json");
      const body = await api.json();
      expect(typeof body.error).toBe("string");
    });
  });

  /*
  FNXC:HybridExecutorBoot 2026-09-26-02:14:
  RUFU-322 recorded the honest boundary of the operator's "reads worked, only mutations failed"
  report. While the holding server is bound, refusal is uniform: every `/api/` route is 503 with the
  operator's exact sentence, a read as much as a mutation. What actually answered during the boot
  stall was `/api/health` and the HTML holding page — not `/api/` reads. This pins that so nobody
  later narrows the outage to the write path, and pins the literal sentence the operator quotes.
  */
  it("refuses reads and mutations alike with the operator's quoted 503 sentence while bound", async () => {
    await withServer(async (server) => {
      const read = await fetch(`http://${HOST}:${server.port}/api/tasks`);
      const mutation = await fetch(`http://${HOST}:${server.port}/api/projects/proj_1`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ isolationMode: "child-process" }),
      });

      expect(read.status).toBe(503);
      expect(mutation.status).toBe(503);
      const readBody = await read.json();
      const mutationBody = await mutation.json();
      expect(readBody.error).toBe("Fusion is starting (database migration may be in progress)");
      expect(mutationBody.error).toBe(readBody.error);

      // The only surfaces that answer during the hold are health and the holding page itself.
      const health = await fetch(`http://${HOST}:${server.port}/api/health`);
      expect(health.status).toBe(200);
      expect((await health.json()).holding).toBe(true);
    });
  });

  it("releases the port on close so the real server can bind", async () => {
    const server = await startMigrationHoldingServer({ port: 0, host: HOST });
    expect(server).not.toBeNull();
    const port = server!.port;
    await server!.close();
    // close() is idempotent.
    await server!.close();
    await expect(fetch(`http://${HOST}:${port}/api/health`)).rejects.toThrow();
  });

  it("fails soft (returns null) when the port is already taken", async () => {
    const first = await startMigrationHoldingServer({ port: 0, host: HOST });
    expect(first).not.toBeNull();
    try {
      const messages: string[] = [];
      const second = await startMigrationHoldingServer({
        port: first!.port,
        host: HOST,
        log: (message) => messages.push(message),
      });
      expect(second).toBeNull();
      expect(messages.some((m) => m.includes("holding page not available"))).toBe(true);
    } finally {
      await first!.close();
    }
  });

  /*
  FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P1/P2):
  The two verdicts a single bind failure can now produce, pinned side by side because they are the card:
  a promised port is fatal and names the live holder, a request that may legally land elsewhere is soft
  and stays cheap. The holder comes from a stubbed socket table, so no fixture needs `ss`/`lsof`/`netstat`
  on PATH, and the tolerant arm asserts it never consults the table at all — the original bug was a boot
  that kept running, and a holder read on that path would be a subprocess spent on nobody's question.
  */
  it("refuses fatally and names the holder when the port was promised", async () => {
    const first = await startMigrationHoldingServer({ port: 0, host: HOST });
    expect(first).not.toBeNull();
    const port = first!.port;
    const ssTable = [
      "State  Recv-Q Send-Q Local Address:Port Peer Address:PortProcess",
      "LISTEN 0      511    0.0.0.0:22         0.0.0.0:*    users:((\"sshd\",pid=1,fd=4))",
      `LISTEN 0      511    127.0.0.1:${port}   0.0.0.0:*    users:((\"node\",pid=4242,fd=22))`,
    ].join("\n");
    const execCommand = vi.fn(async () => ssTable);

    try {
      const error = await startMigrationHoldingServer({
        port,
        host: HOST,
        strict: true,
        portSource: "flag",
        holderDeps: { execCommand, platform: "linux" },
      }).catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(ExplicitPortInUseError);
      const refusal = error as ExplicitPortInUseError;
      expect(refusal.requestedPort).toBe(port);
      expect(refusal.host).toBe(HOST);
      expect(refusal.source).toBe("flag");
      expect(refusal.holder).toMatchObject({ pid: 4242, command: "node" });
      expect(refusal.message).toContain(`pid 4242`);
      expect(refusal.message).toContain("refuses to serve on a different port");
      expect(execCommand).toHaveBeenCalledTimes(1);
    } finally {
      await first!.close();
    }
  });

  it("asks the socket table nothing when the request allowed a different port", async () => {
    const first = await startMigrationHoldingServer({ port: 0, host: HOST });
    expect(first).not.toBeNull();
    const execCommand = vi.fn(async () => {
      throw new Error("the tolerant path must not read the socket table");
    });

    try {
      const second = await startMigrationHoldingServer({
        port: first!.port,
        host: HOST,
        holderDeps: { execCommand, platform: "linux" },
        log: () => {},
      });
      expect(second).toBeNull();
      expect(execCommand).not.toHaveBeenCalled();
    } finally {
      await first!.close();
    }
  });

  /*
  FNXC:PortPromise 2026-11-24-14:56 (RUFU-1166, code-review P2):
  The holder read is bounded observation, never an action: whatever the socket table says, this path
  sends no signal. Asserted by pinning the tool list the stub is allowed to see — an added `kill`/`fuser`
  call would surface here as an unexpected command rather than as a process the operator lost.
  */
  it("observes the holder with read-only tools only", async () => {
    const first = await startMigrationHoldingServer({ port: 0, host: HOST });
    expect(first).not.toBeNull();
    const seen: string[] = [];
    try {
      await startMigrationHoldingServer({
        port: first!.port,
        host: HOST,
        strict: true,
        holderDeps: {
          platform: "linux",
          execCommand: async (command, args) => {
            seen.push([command, ...args].join(" "));
            return "";
          },
        },
      }).catch(() => undefined);
    } finally {
      await first!.close();
    }
    expect(seen).toEqual(["ss -ltnp"]);
  });
});
