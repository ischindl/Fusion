/**
 * FNXC:HostDotenvBackendGuard 2026-12-07-22:08 (RUFU-795):
 * The measured RUFU-795 operator saw only
 *   `Error: startup-factory: failed to initialize PostgreSQL schema backend: connect ECONNREFUSED ...`
 * and could not tell WHICH database Fusion resolved or that a host `.env` DATABASE_URL had been
 * adopted. These tests pin the provenience the failure now carries: the resolved backend
 * (credentials redacted, never the raw URL), the failed phase, the cause, and the one remedy that
 * names where backend-selection keys are allowed to come from (FUSION_DOTENV_BACKEND=1).
 *
 * They also pin the invariant that matters most for this task: the raw connection string /
 * password never appears in the failure text, for either backend mode.
 */

import { describe, expect, it } from "vitest";
import {
  formatPostgresSchemaBackendBootError,
  describeStartupBackendProvenance,
  STARTUP_BACKEND_KEY_REMEDY,
} from "../../postgres/startup-factory.js";
import { resolveBackendWithOptions } from "../../postgres/backend-resolver.js";

const HOST_PASSWORD = "super-secret-pw";
const EXTERNAL_URL = `postgresql://stash:${HOST_PASSWORD}@127.0.0.1:5432/stash`;

function externalBackend() {
  return resolveBackendWithOptions({ databaseUrl: EXTERNAL_URL });
}

function embeddedBackend() {
  return resolveBackendWithOptions({ databaseUrl: null });
}

describe("describeStartupBackendProvenance (RUFU-795)", () => {
  it("returns an empty sentence when no backend is known", () => {
    expect(describeStartupBackendProvenance(undefined)).toBe("");
  });

  it("names the embedded backend without any connection string", () => {
    const sentence = describeStartupBackendProvenance(embeddedBackend());
    expect(sentence).toContain("embedded");
    expect(sentence).toContain("DATABASE_URL unset");
    expect(sentence).not.toContain("postgresql://");
  });

  it("names the external backend with the password redacted", () => {
    const sentence = describeStartupBackendProvenance(externalBackend());
    expect(sentence).toContain("external");
    expect(sentence).toContain("127.0.0.1");
    // The host and database survive (they are the diagnostic), the password does not.
    expect(sentence).not.toContain(HOST_PASSWORD);
    expect(sentence).toContain("********");
  });
});

describe("STARTUP_BACKEND_KEY_REMEDY (RUFU-795)", () => {
  it("names the opt-in variable and the process-environment rule", () => {
    expect(STARTUP_BACKEND_KEY_REMEDY).toContain("FUSION_DOTENV_BACKEND=1");
    expect(STARTUP_BACKEND_KEY_REMEDY).toContain("DATABASE_URL");
    expect(STARTUP_BACKEND_KEY_REMEDY).toContain("process environment");
  });
});

describe("formatPostgresSchemaBackendBootError provenience (RUFU-795)", () => {
  it("keeps the historical message shape when no backend context is supplied", async () => {
    const message = await formatPostgresSchemaBackendBootError(new Error("connection refused"));
    expect(message).toMatch(/^startup-factory: failed to initialize PostgreSQL schema backend:/);
    expect(message).toContain("connection refused");
    // No context means no provenience and no remedy: the bare formatter is unchanged.
    expect(message).not.toContain("Resolved backend:");
    expect(message).not.toContain("FUSION_DOTENV_BACKEND");
  });

  it("names the external backend, the phase, the cause, and the remedy", async () => {
    const message = await formatPostgresSchemaBackendBootError(
      new Error("password authentication failed for user \"stash\""),
      { backend: externalBackend(), phase: "schemaBackend" },
    );
    expect(message).toMatch(/^startup-factory: failed to initialize PostgreSQL schema backend:/);
    expect(message).toContain("Failed phase: schemaBackend.");
    expect(message).toContain("Resolved backend: external");
    expect(message).toContain("password authentication failed");
    expect(message).toContain("FUSION_DOTENV_BACKEND=1");
  });

  it("never leaks the raw connection string or password for an external backend", async () => {
    const message = await formatPostgresSchemaBackendBootError(
      new Error("connect ECONNREFUSED 127.0.0.1:5432"),
      { backend: externalBackend(), phase: "connect" },
    );
    expect(message).not.toContain(HOST_PASSWORD);
    expect(message).not.toContain(EXTERNAL_URL);
    expect(message).toContain("********");
  });

  it("names the embedded backend and still carries the remedy", async () => {
    const message = await formatPostgresSchemaBackendBootError(
      new Error("initdb failed"),
      { backend: embeddedBackend(), phase: "applySchema" },
    );
    expect(message).toContain("Failed phase: applySchema.");
    expect(message).toContain("Resolved backend: embedded");
    expect(message).toContain("FUSION_DOTENV_BACKEND=1");
    expect(message).not.toContain("postgresql://");
  });

  it("preserves the non-UTF-8 encoding hint alongside the provenience", async () => {
    const message = await formatPostgresSchemaBackendBootError(
      new Error('character with byte sequence 0xe2 in encoding "UTF8" has no equivalent in encoding "WIN1252"'),
      { backend: embeddedBackend(), phase: "applySchema" },
    );
    expect(message).toContain("has no equivalent in encoding");
    expect(message).toContain("Resolved backend: embedded");
    expect(message).toContain("FUSION_DOTENV_BACKEND=1");
  });

  it("omits the phase note when only a backend is supplied", async () => {
    const message = await formatPostgresSchemaBackendBootError(
      new Error("boom"),
      { backend: externalBackend() },
    );
    expect(message).not.toContain("Failed phase:");
    expect(message).toContain("Resolved backend: external");
    expect(message).toContain("FUSION_DOTENV_BACKEND=1");
  });
});