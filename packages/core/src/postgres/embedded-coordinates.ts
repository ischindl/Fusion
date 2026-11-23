/*
 * Embedded-cluster coordinates: the pure, credential-default and postmaster.pid facts about the
 * embedded PostgreSQL cluster, with no dependency on the `embedded-postgres` package.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821):
 * These five facts used to be reachable only through `embedded-lifecycle.ts`, which imports
 * `embedded-postgres` and is therefore deliberately absent from every core barrel (see
 * `postgres/index.ts` — bundling that package into the CLI breaks the CLI bundle and the boot smoke).
 * The consequence was that nothing outside the boot path could ask "is an embedded cluster running, on
 * which port, in which data dir" without starting one, so `fn db schema` had no way to read the drift
 * state on an embedded install — the default install. This module is the seam: it holds the definitions
 * (moved here verbatim, so there is exactly ONE of each), imports only node:fs and node:path, and is
 * exported from the barrels. `embedded-lifecycle.ts` re-exports all of it, so every pre-existing import
 * site keeps working unchanged.
 *
 * Contract this module owns:
 * - the data-dir default,
 * - postmaster.pid field order (line 1 = pid, line 4 = TCP port),
 * - the default credentials/database and the URL shape that combines them.
 * Nothing here starts, stops, or repairs a cluster.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

/** Default credentials for the embedded cluster. Chosen to match embedded-postgres defaults. */
export const DEFAULT_EMBEDDED_USER = "postgres";
export const DEFAULT_EMBEDDED_PASSWORD = "password";
/** Default application database name created/ensured on the embedded cluster. */
export const DEFAULT_EMBEDDED_DATABASE = "fusion";

/**
 * FNXC:PostgresEmbedded 2026-06-24-09:05:
 * Default data directory location for the embedded cluster. Mirrors the
 * Paperclip layout (`~/.paperclip/instances/default/db/`) but under Fusion's
 * own storage area. The full package uses this default; tests override it with
 * a temp directory.
 */
export function defaultEmbeddedDataDir(): string {
  const home = process.env.HOME || process.env.USERPROFILE || process.cwd();
  return join(home, ".fusion", "embedded-postgres", "default");
}

/**
 * Read the port from a postmaster.pid file. The standard PostgreSQL format is:
 *   Line 1 (index 0): PID
 *   Line 2 (index 1): Data directory path
 *   Line 3 (index 2): Postmaster start timestamp
 *   Line 4 (index 3): Port number
 *   Line 5 (index 4): Unix socket directory
 *   Line 6 (index 5): Listen address (e.g. localhost or *)
 *   Line 7 (index 6): Shared memory key and id
 *   Line 8 (index 7): Status
 *
 * FNXC:PostgresCutover 2026-06-27-14:30 (fix code-review P1):
 * The earlier correction still encoded the wrong field order and read line 5
 * (the socket directory). Read PostgreSQL's actual line 4 port field so a
 * second Fusion process joins the running postmaster instead of attempting a
 * colliding start that can wedge extension TaskStore boot.
 *
 * Returns null if the file cannot be read or parsed.
 */
export function readPortFromPostmasterPid(dataDir: string): number | null {
  try {
    const content = readFileSync(join(dataDir, "postmaster.pid"), "utf-8");
    const lines = content.split("\n");
    // Line 4 (index 3) is the TCP port in standard PostgreSQL postmaster.pid.
    const portStr = lines[3]?.trim();
    if (portStr) {
      const port = parseInt(portStr, 10);
      if (!isNaN(port) && port > 0) return port;
    }
    return null;
  } catch {
    return null;
  }
}

/** Read the postmaster OS pid from line 1 (index 0) of postmaster.pid, or null. */
export function readPidFromPostmasterPid(dataDir: string): number | null {
  try {
    const lines = readFileSync(join(dataDir, "postmaster.pid"), "utf-8").split("\n");
    const pid = parseInt((lines[0] ?? "").trim(), 10);
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Build the `postgresql://` connection URL for the embedded cluster.
 *
 * FNXC:WindowsDesktopPackaging 2026-07-15-05:00:
 * Prefer 127.0.0.1 on Windows. `localhost` can resolve to ::1 first; the
 * non-admin postmaster path and some Windows loopback policies made IPv6
 * connects hang while IPv4 was fine, which blocked ensureDatabase after the
 * cluster was already ready.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821): extracted from
 * `EmbeddedPostgresLifecycle.buildUrl` so the lifecycle and a read-only reader
 * (fn db schema) share one URL shape instead of agreeing by coincidence. The
 * result carries a credential: callers must never print it.
 */
export function buildEmbeddedUrl(
  port: number,
  options: {
    database?: string;
    user?: string;
    password?: string;
  } = {},
): string {
  const database = options.database ?? DEFAULT_EMBEDDED_DATABASE;
  const user = options.user ?? DEFAULT_EMBEDDED_USER;
  const password = options.password ?? DEFAULT_EMBEDDED_PASSWORD;
  const host = process.platform === "win32" ? "127.0.0.1" : "localhost";
  return `postgresql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}/${encodeURIComponent(database)}`;
}

/** What a read-only probe learned about an embedded cluster. */
export interface EmbeddedClusterTarget {
  /** Data directory the probe read. */
  readonly dataDir: string;
  /** Postmaster OS pid read from line 1, or null when the file is absent/unparseable. */
  readonly pid: number | null;
  /** TCP port read from line 4, or null when the file is absent/unparseable. */
  readonly port: number | null;
  /** Connection URL for {@link port}; null exactly when `port` is null. Never print this. */
  readonly runtimeUrl: string | null;
}

/**
 * Read the embedded cluster's coordinates off disk without starting, joining, or repairing anything.
 *
 * FNXC:SchemaDriftRepair 2026-11-23-03:45 (RUFU-821): this is the read-only sibling of the lifecycle's
 * optimistic join. A null `port` means "no evidence of a running cluster", which is a fact a caller
 * reports, never a reason to start one — booting a postmaster to ask a question is exactly what the
 * drift report must not do.
 */
export function readEmbeddedClusterTarget(
  dataDir: string = defaultEmbeddedDataDir(),
): EmbeddedClusterTarget {
  const port = readPortFromPostmasterPid(dataDir);
  return {
    dataDir,
    pid: readPidFromPostmasterPid(dataDir),
    port,
    runtimeUrl: port === null ? null : buildEmbeddedUrl(port),
  };
}
