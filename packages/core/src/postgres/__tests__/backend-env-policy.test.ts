import { describe, expect, it } from "vitest";
import {
  BACKEND_ENV_KEYS,
  DOTENV_BACKEND_OPT_IN_ENV,
  DATABASE_URL_ENV,
  DATABASE_MIGRATION_URL_ENV,
  ignoredBackendEnvNotice,
  isBackendEnvKey,
  isDotenvBackendOptIn,
} from "../backend-env-policy.js";
import { DATABASE_URL_ENV, DATABASE_MIGRATION_URL_ENV } from "../backend-resolver.js";

/*
FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
The policy set is exactly the two resolver keys. A host `.env` must keep loading every OTHER
variable unchanged (FUSION_TEST_DATABASE_URL included - it is a test-mode target, not a
backend selector), and the opt-in must refuse self-authorization from falsy shapes.
*/

describe("backend env policy", () => {
  it("treats exactly DATABASE_URL and DATABASE_MIGRATION_URL as backend keys", () => {
    expect([...BACKEND_ENV_KEYS].sort()).toEqual(
      [DATABASE_URL_ENV, DATABASE_MIGRATION_URL_ENV].sort(),
    );
    expect(isBackendEnvKey("DATABASE_URL")).toBe(true);
    expect(isBackendEnvKey("DATABASE_MIGRATION_URL")).toBe(true);
  });

  it("does not classify test-mode or unrelated keys as backend keys", () => {
    expect(isBackendEnvKey("FUSION_TEST_DATABASE_URL")).toBe(false);
    expect(isBackendEnvKey("FUSION_TEST_DATABASE_MIGRATION_URL")).toBe(false);
    expect(isBackendEnvKey("FUSION_DOTENV_BACKEND")).toBe(false);
    expect(isBackendEnvKey("DATABASE_PASSWORD")).toBe(false);
  });

  it("accepts the same truthy value set as the CLI quiet gate", () => {
    for (const truthy of ["1", "true", "yes", "on", "  YES ", "On"]) {
      expect(isDotenvBackendOptIn({ [DOTENV_BACKEND_OPT_IN_ENV]: truthy })).toBe(true);
    }
  });

  it("treats 0, empty string, no, and absence as opt-out", () => {
    for (const falsy of ["0", "", "no", "false", "maybe"]) {
      expect(isDotenvBackendOptIn({ [DOTENV_BACKEND_OPT_IN_ENV]: falsy })).toBe(false);
    }
    expect(isDotenvBackendOptIn({})).toBe(false);
  });

  it("names the file and key, the opt-in variable, and never the value", () => {
    const notice = ignoredBackendEnvNotice({
      file: "/host/project/.env",
      key: "DATABASE_URL",
    });
    expect(notice).toContain("/host/project/.env");
    expect(notice).toContain("DATABASE_URL");
    expect(notice).toContain("FUSION_DOTENV_BACKEND=1");
    // The notice is built from the file path and key name only; a caller passing a value
    // is impossible by construction (the signature carries no value slot).
    expect(notice).not.toContain("postgresql://");
    expect(notice).not.toContain("secret");
  });
});