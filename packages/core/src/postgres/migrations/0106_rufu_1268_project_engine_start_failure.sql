/*
FNXC:EngineStartFailureSurfacing 2026-12-18-02:30 (RUFU-1268):
One row per project recording the last engine-start failure, so the board process (which runs as a
separate `fn dashboard --no-engine` host over the SAME central PostgreSQL database) can read a fact
the engine process wrote. The pre-existing record (`lastStartFailures` in ProjectEngineManager)
lived only in the memory of the process that attempted the start, so on the board surface a start
failure was unreachable by construction, and the leftover `merging`/`merging-pr` task row that
caused the crash also made the status read answer `connected: true`. Mirrors the `project_health`
table shape: text PK on project_id, text ISO-8601 timestamps (central's convention), cascade FK so
project deletion cleans the record up for free. Idempotent DDL; the schema-applier apply block
guards on relation presence so an anchorless fixture never raises 42P01.
*/

CREATE SCHEMA IF NOT EXISTS central;

CREATE TABLE IF NOT EXISTS central.project_engine_start_failure (
  project_id text PRIMARY KEY REFERENCES central.projects(id) ON DELETE CASCADE,
  failed_at text NOT NULL,
  first_failed_at text NOT NULL,
  updated_at text NOT NULL,
  stage text NOT NULL,
  message text,
  timed_out boolean NOT NULL DEFAULT false,
  failure_count integer NOT NULL DEFAULT 1,
  host text,
  pid integer
);