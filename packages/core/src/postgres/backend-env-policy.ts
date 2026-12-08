/**
 * Backend-selection environment policy.
 *
 * FNXC:HostDotenvBackendGuard 2026-12-07-21:03:
 * `DATABASE_URL` (and its migration companion) is the one variable that decides WHICH database
 * Fusion considers its own. Measured on RUFU-795: running the CLI inside a host project whose
 * `.env` carried the host application's `DATABASE_URL` made Fusion adopt that foreign target,
 * fail at `backend.applySchema` on authentication, and surface it as a warn line with an empty
 * stdout - the command read as a silent nil-effect. Backend selection is Fusion configuration,
 * not a cwd accident: these keys are honored from `.env` only after an explicit process-level
 * opt-in (`FUSION_DOTENV_BACKEND`) that was already present in the shell BEFORE any `.env` file
 * was read, so a host `.env` can never authorize itself.
 *
 * This module is the single vocabulary both the CLI `.env` loader (packages/cli/src/bin.ts) and
 * the startup-failure text (packages/core/src/postgres/startup-factory.ts) consume, so the
 * notice, the opt-in name, and the key set cannot drift between surfaces.
 */

import { DATABASE_URL_ENV, DATABASE_MIGRATION_URL_ENV } from "./backend-resolver.js";

/**
 * The environment keys that select the Fusion PostgreSQL backend.
 *
 * Exactly the two resolver keys - `FUSION_TEST_DATABASE_URL` and every other variable are NOT
 * backend keys and keep loading from `.env` unchanged. Adding a key here is a policy decision:
 * it changes what a host `.env` is allowed to influence.
 */
export const BACKEND_ENV_KEYS: readonly string[] = Object.freeze([
  DATABASE_URL_ENV,
  DATABASE_MIGRATION_URL_ENV,
]);

/** True when `key` decides which database Fusion treats as its own. */
export function isBackendEnvKey(key: string): boolean {
  return BACKEND_ENV_KEYS.includes(key);
}

/**
 * The process-level opt-in that lets cwd `.env` files carry backend keys.
 *
 * It must be set in the shell (or systemd unit / launcher environment) BEFORE the CLI reads any
 * `.env` file. A `FUSION_DOTENV_BACKEND=1` written INSIDE a `.env` file has no effect by design:
 * the file that would be authorized is the same file that would grant the authorization.
 */
export const DOTENV_BACKEND_OPT_IN_ENV = "FUSION_DOTENV_BACKEND";

/**
 * Truthiness for the opt-in, using the same value set as the CLI quiet gate
 * (`packages/cli/src/output.ts` `isTruthyEnvFlag`): `1|true|yes|on`, case-insensitive, trimmed.
 * `0`, `""`, and `no` are falsy.
 */
export function isDotenvBackendOptIn(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env[DOTENV_BACKEND_OPT_IN_ENV];
  if (value === undefined) return false;
  return ["1", "true", "yes", "on"].includes(value.trim().toLowerCase());
}

/**
 * The stderr sentence printed once per skipped backend key.
 *
 * It names the FILE and the KEY, the opt-in variable, and the supported channel where the value
 * belongs. It never carries the value: a connection string is credential material and must not
 * leak into logs (see credential-redact.ts for the same discipline on the resolved backend).
 */
export function ignoredBackendEnvNotice(input: { file: string; key: string }): string {
  return `[env] Ignored ${input.key} from ${input.file}: backend-selection keys are read from ` +
    `the process environment (shell / service unit / launcher), not from a cwd .env file. ` +
    `To opt in, set ${DOTENV_BACKEND_OPT_IN_ENV}=1 in the shell before running Fusion.`;
}
