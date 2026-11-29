/**
 * FNXC:CodeOrganization 2026-07-22-17:00:
 * Domain barrel for core/secrets.
 */
export * from "./master-key.js";
export * from "./oauth-credential-interop.js";
/*
FNXC:BearerTokenSink 2026-11-23-11:10 (RUFU-687):
The bearer-token scrub lives beside `redactSecrets` deliberately: the two are different tools. `redactSecrets`
strips long hex/base64 and would erase git SHAs from log lines; the bearer scrub is credential-specific and
is the one the shared loggers apply. See the module header for the measured defect.
*/
export * from "./redact-bearer-token.js";
export * from "./redact-secrets.js";
export * from "./secret-access-policy.js";
export * from "./secrets-crypto.js";
export * from "./secrets-store.js";
export * from "./secrets-sync.js";
export * from "./secrets-sync-passphrase.js";
