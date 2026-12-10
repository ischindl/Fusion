/*
FNXC:PgTestReservedPorts 2026-12-09-22:45 (RUFU-848):
ONE code-owned default test-server port, shared by scripts/pg-test-server.mjs, the pg test
harness, and every test that derives its own FUSION_PG_TEST_URL_BASE fallback. This module
deliberately has NO imports and NO side effects: pg-test-harness.ts computes PG_AVAILABLE at
module load and pays a live TCP probe, so a test file that only needs the default URL must be
able to import it without dragging the probe (and its lane-disposition announcement) along.

Safety rationale: the harness issues CREATE/DROP DATABASE, so an unconfigured default that
resolved to the global PostgreSQL port (5432) could point that destructive path at a database
this repository does not own. 25432 is below the Linux ephemeral range, is not the global
PostgreSQL default, is reserved by nothing (4040 and 5432 are the reserved set, and
FUSION_RESERVED_PORTS only adds), and is already the port this team's own runbooks use.
*/

export const DEFAULT_PG_TEST_PORT = 25432;
export const DEFAULT_PG_TEST_URL_BASE = `postgresql://localhost:${DEFAULT_PG_TEST_PORT}`;